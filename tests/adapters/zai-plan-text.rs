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
}
