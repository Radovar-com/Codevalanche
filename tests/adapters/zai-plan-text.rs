//! Native ZCode launcher behavior against a synthetic child process.
#[cfg(unix)]
mod process {
    use super::super::*;
    use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use crate::text_models::zai_plan_server::Process;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::os::unix::fs::PermissionsExt;

    struct NoNetwork;
    impl HttpTransport for NoNetwork {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("none".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("none".into())
        }
    }

    struct Home {
        dir: PathBuf,
        context: Context,
    }
    fn home(case: &Value, name: &str) -> Home {
        let dir = std::env::temp_dir().join(format!("zai-plan-{}-{}", std::process::id(), name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("profile")).unwrap();
        let reason = case["installation"]["reason"].as_str();
        let bundle = dir.join("zcode.cjs");
        let config = dir.join("config.json");
        if reason != Some("bundle_missing") {
            std::fs::write(&bundle, "").unwrap();
        }
        let provider = json!({"provider": {"builtin:zai-coding-plan": {"enabled": true, "kind": "anthropic", "source": "custom", "options": {"baseURL": "https://api.z.ai/api/anthropic", "apiKeyRequired": true, "apiKey": "synthetic-zcode-key"}}}});
        match reason {
            Some("provider_config_missing") => {}
            Some("provider_config_unreadable") => std::fs::write(&config, "{ not json").unwrap(),
            Some("provider_config_invalid") => std::fs::write(&config, json!({"provider": {}}).to_string()).unwrap(),
            _ => std::fs::write(&config, provider.to_string()).unwrap(),
        }
        // The synthetic runtime slot is replaced by the shell wrapper in child().
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(format!("node{}", std::env::consts::EXE_SUFFIX)), "").unwrap();
        let env = BTreeMap::from([
            ("CODEVALANCHE_ZCODE_CLI_PATH".to_owned(), bundle.to_string_lossy().into_owned()),
            ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".to_owned(), config.to_string_lossy().into_owned()),
            ("PATH".to_owned(), bin.to_string_lossy().into_owned()),
        ]);
        let context = Context::new(dir.join("profile"), env, 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(NoCustody)).unwrap();
        Home { dir, context }
    }

    fn child(script: &str) -> (Home, Value) {
        let case = json!({"installation": null});
        let home = home(&case, &format!("proc{}", script.len()));
        std::fs::write(home.dir.join("zcode.cjs"), script).unwrap();
        std::fs::set_permissions(home.dir.join("zcode.cjs"), std::fs::Permissions::from_mode(0o700)).unwrap();
        // The person's own `node` on PATH runs the bundle (L5g); here a
        // wrapper that hands the script to the shell.
        let bin = home.dir.join("bin");
        std::fs::write(bin.join("node"), "#!/bin/sh\nexec /bin/sh \"$@\"\n").unwrap();
        std::fs::set_permissions(bin.join("node"), std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut env = home.context.env.clone();
        env.insert("PATH".into(), format!("{}:/usr/bin:/bin", bin.display()));
        let context = Context::new(home.dir.join("profile"), env, 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(NoCustody)).unwrap();
        (Home { dir: home.dir.clone(), context }, json!({"modelId": "zai-plan:glm-5.2", "prompt": "hello"}))
    }
    const ANSWERS: &str = r#"read first; echo '{"id":"1","result":{"ok":true}}'; read second; echo '{"id":"2","result":{"text":"from the child"}}'; cat >/dev/null"#;

    #[test]
    fn the_real_launcher_asks_the_app_server_and_ends_it() {
        let (home, options) = child(ANSWERS);
        let answer = invoke(&home.context, &Process::from_context(&home.context), &options, &Cancellation::new()).unwrap();
        assert_eq!(answer.text, "from the child");
        assert_eq!(answer.usage["source"], "unavailable");
        let _ = std::fs::remove_dir_all(&home.dir);
    }
    #[test]
    fn a_quota_refusal_from_the_child_is_a_typed_quota_error() {
        let (home, options) = child(r#"read a; echo '{"id":"1","result":{}}'; read b; echo '{"id":"2","error":{"code":-32603,"message":"nope","data":{"status":429,"resetAt":"2026-12-01T10:00:00Z"}}}'; cat >/dev/null"#);
        match invoke(&home.context, &Process::from_context(&home.context), &options, &Cancellation::new()) {
            Err(RouteError::Quota(quota)) => assert_eq!((quota.reset_at.as_deref(), quota.rate_limit_type.as_deref()), (Some("2026-12-01T10:00:00.000Z"), Some("zcode_subscription_quota"))),
            other => panic!("{other:?}"),
        }
        let _ = std::fs::remove_dir_all(&home.dir);
    }
    #[test]
    fn a_request_the_child_makes_of_the_client_fails_it_closed() {
        let (home, options) = child(r#"read a; echo '{"id":"7","method":"fs/read","params":{}}'; cat >/dev/null"#);
        let error = invoke(&home.context, &Process::from_context(&home.context), &options, &Cancellation::new()).unwrap_err();
        assert_eq!(error.message(), "zcode_protocol_forbidden_client_request");
        let _ = std::fs::remove_dir_all(&home.dir);
    }
    #[test]
    fn a_child_that_exits_is_a_closed_process_and_bad_output_is_refused() {
        let (home, options) = child("read a; exit 3");
        assert_eq!(invoke(&home.context, &Process::from_context(&home.context), &options, &Cancellation::new()).unwrap_err().message(), "zcode_protocol_process_closed");
        let (home_two, options) = child(r#"read a; echo 'not json'; cat >/dev/null"#);
        assert_eq!(invoke(&home_two.context, &Process::from_context(&home_two.context), &options, &Cancellation::new()).unwrap_err().message(), "zcode_protocol_invalid_json");
        let (home_three, options) = child(r#"read a; echo '{"id":"01","result":{}}'; cat >/dev/null"#);
        assert_eq!(invoke(&home_three.context, &Process::from_context(&home_three.context), &options, &Cancellation::new()).unwrap_err().message(), "zcode_protocol_invalid_response_id");
        for dir in [&home.dir, &home_two.dir, &home_three.dir] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
    #[test]
    fn cancel_ends_a_generation_that_never_answers() {
        let (home, options) = child(r#"read a; echo '{"id":"1","result":{}}'; read b; sleep 30"#);
        let cancel = Cancellation::new();
        let other = cancel.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            other.cancel();
        });
        let started = std::time::Instant::now();
        let error = invoke(&home.context, &Process::from_context(&home.context), &options, &cancel).unwrap_err();
        assert!(matches!(error, RouteError::Text(TextError::Aborted)), "{error:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
        thread.join().unwrap();
        let _ = std::fs::remove_dir_all(&home.dir);
    }

    // ------------------------------------------------ the frozen answers of the old Node route

    type Log = Arc<std::sync::Mutex<Vec<Value>>>;
    /// The app-server of one frozen case: it writes down what it is asked and answers from the case's script.
    struct Scripted {
        script: Value,
        config: PathBuf,
        log: Log,
    }
    impl ZcodeLauncher for Scripted {
        fn start(&self, spawn: &Spawn, _: &Cancellation) -> Result<Box<dyn ZcodeChannel>, String> {
            assert!(spawn.workspace.is_dir());
            self.log.lock().unwrap().push(json!({"client": spawn.workspace}));
            if self.script["createClientThrows"] == true {
                return Err("spawn_failed".into());
            }
            if self.script["keyThrows"] == true {
                std::fs::write(&self.config, json!({"provider": {}}).to_string()).unwrap();
            }
            Ok(Box::new(Scripted { script: self.script.clone(), config: self.config.clone(), log: self.log.clone() }))
        }
    }
    impl ZcodeChannel for Scripted {
        fn request(&mut self, method: &str, params: Value, cancel: &Cancellation) -> Result<Value, ChannelError> {
            self.log.lock().unwrap().push(json!({"request": method, "params": params}));
            let answer = &self.script[if method == "workspace/generateText" { "generate" } else { "registry" }];
            if answer["abort"] == true {
                cancel.cancel();
                return Err(ChannelError::Aborted);
            }
            if let Some(code) = answer["throws"].as_str() {
                return Err(ChannelError::Plain(code.into()));
            }
            if let Some(refusal) = answer.get("reject") {
                return Err(ChannelError::Rpc { code: -32603, message: refusal["message"].as_str().unwrap().into(), data: refusal["data"].clone() });
            }
            Ok(answer.get("result").cloned().unwrap_or(json!({"text": "answer"})))
        }
        fn dispose(&mut self) -> Result<(), String> {
            self.log.lock().unwrap().push(json!("dispose"));
            Ok(())
        }
    }
    /// The parts of a failure both sides name.
    fn failure(error: &RouteError) -> Value {
        let mut shown = json!({"message": error.message(), "code": null, "causeCode": null, "retryable": null, "failureClass": null, "quota": null});
        match error {
            RouteError::Text(TextError::Aborted) => shown["message"] = json!("aborted"),
            RouteError::Provider(failure) => {
                shown["code"] = json!(failure.code);
                shown["causeCode"] = json!(failure.cause_code);
                shown["retryable"] = json!(failure.retryable);
                shown["failureClass"] = json!(failure.failure_class);
            }
            RouteError::Quota(quota) => {
                shown["code"] = json!("subscription_quota_exhausted");
                shown["quota"] = json!({"provider": quota.provider, "modelId": quota.model_id, "authRoute": quota.auth_route, "resetAt": quota.reset_at, "rateLimitType": quota.rate_limit_type});
            }
            _ => {}
        }
        shown
    }
    fn frozen_failure(error: &Value) -> Value {
        let aborted = error["name"] == "AbortError";
        let quota = error["quota"].as_object().map(|quota| {
            // The native error says the rest by its type: nothing was accepted and no text came.
            assert_eq!((quota["promptAccepted"].as_bool(), quota["partialOutput"].as_bool()), (Some(false), Some(false)));
            ["provider", "modelId", "authRoute", "resetAt", "rateLimitType"].into_iter().map(|name| (name.to_owned(), quota[name].clone())).collect::<serde_json::Map<_, _>>()
        });
        json!({
            "message": if aborted { json!("aborted") } else { error["message"].clone() }, "code": if aborted { Value::Null } else { error["code"].clone() },
            "causeCode": error["causeCode"], "retryable": error["retryable"], "failureClass": error["failureClass"], "quota": quota,
        })
    }

    #[test]
    fn every_frozen_plan_call_asks_and_ends_the_same() {
        let fixture: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/zai-plan-text-node.json"))).unwrap();
        let mut wrong = Vec::new();
        for case in fixture["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let home = home(case, &format!("frozen{name}"));
            let log = Log::default();
            let launcher = Scripted { script: case["script"].clone(), config: home.dir.join("config.json"), log: log.clone() };
            let cancel = Cancellation::new();
            if case["abortBefore"] == true {
                cancel.cancel();
            }
            let outcome = match invoke(&home.context, &launcher, &case["options"], &cancel) {
                Ok(answer) => json!({"ok": {"text": answer.text, "usage": answer.usage}}),
                Err(error) => json!({"error": failure(&error)}),
            };
            let mut asked: Vec<Value> = std::mem::take(&mut *log.lock().unwrap());
            // Node made up a workspace name and an identity; every use of ours must be the same one.
            let workspace = asked.first().and_then(|event| event["client"].as_str()).map(str::to_owned);
            for event in &mut asked {
                if let Some(place) = event.get_mut("params").and_then(|params| params.get_mut("workspace")) {
                    assert_eq!(place["workspacePath"].as_str(), workspace.as_deref());
                    assert_eq!(place["workspaceIdentity"], place["workspaceKey"]);
                    *place = json!("the workspace");
                }
                if event.get("client").is_some() {
                    *event = json!("client");
                }
            }
            assert!(workspace.is_none_or(|path| !Path::new(&path).exists()), "{name}: the workspace is still there");
            let written = crate::storage::read_json(&crate::usage::store_path(&home.context)).unwrap_or_default().unwrap_or_default();
            let native = json!({"events": asked, "outcome": outcome, "usage": written["zai-plan"]["fiveHourStatus"], "resetsAt": written["zai-plan"]["fiveHourResetsAt"]});
            let events: Vec<Value> = case["events"].as_array().unwrap().iter().filter_map(|event| {
                if event.get("client").is_some() {
                    return Some(json!("client"));
                }
                if event == "dispose" {
                    return Some(event.clone());
                }
                event.get("request").map(|_| {
                    let mut event = event.clone();
                    event["params"]["workspace"] = json!("the workspace");
                    event
                })
            }).collect();
            let outcome = match case["outcome"].get("error") {
                Some(error) => json!({"error": frozen_failure(error)}),
                None => {
                    // Node's `diagnostics` were for its own log; the level they named is in the request above.
                    let mut answer = case["outcome"].clone();
                    answer["ok"].as_object_mut().unwrap().remove("diagnostics");
                    answer
                }
            };
            let kept = &case["usageWritten"]["zai-plan"];
            let frozen = json!({"events": events, "outcome": outcome, "usage": kept["fiveHourStatus"], "resetsAt": kept["fiveHourResetsAt"]});
            if native != frozen {
                wrong.push(format!("{name}\n  frozen {frozen}\n  native {native}"));
            }
            let _ = std::fs::remove_dir_all(&home.dir);
        }
        assert!(wrong.is_empty(), "{} calls differ:\n{}", wrong.len(), wrong.join("\n"));
    }
    #[cfg(feature = "usage")]
    #[test]
    fn every_frozen_reset_is_the_same_second() {
        let fixture: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/zai-plan-text-node.json"))).unwrap();
        for row in fixture["resets"].as_array().unwrap() {
            assert_eq!(json!(reset_seconds(row["value"].as_str())), row["seconds"], "{row}");
        }
    }
}
