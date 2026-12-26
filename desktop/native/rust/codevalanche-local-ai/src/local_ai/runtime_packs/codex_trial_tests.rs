    use super::*;
    use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use serde_json::json;
    use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, sync::Arc};

    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    impl SecretCustody for Offline {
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

    /// A healthy Codex that waits before each answer; the step the limit ran out in.
    fn slow(version: &str, initialize: &str, models: &str) -> Result<(), CodexTrialFailure> {
        let root = tempfile::tempdir().unwrap();
        let codex = root.path().join("codex");
        std::fs::write(&codex, format!(r#"#!/bin/sh
if [ "$1" = --version ]; then sleep {version}; echo 'codex-cli 0.180.0'; exit 0; fi
while IFS= read -r line; do case "$line" in
*'"initialize"'*) sleep {initialize}; printf '{{"id":1,"result":{{"userAgent":"stand-in","codexHome":"%s","platformFamily":"unix","platformOs":"linux"}}}}\n' "$CODEX_HOME";;
*'"model/list"'*) sleep {models}; printf '{{"id":2,"result":{{"data":[{{"id":"codex"}}]}}}}\n';;
esac; done
"#)).unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ctx = Context::new(root.path().join("profile"), BTreeMap::new(), 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
        let mut trial = Trial::new(Duration::from_secs(2));
        let descriptor = json!({"payload":[],"entrypoint":"codex","engineVersion":"0.180.0"});
        super::super::canary(&ctx, &descriptor, root.path(), &mut trial).map_err(|code| trial.failure(code))
    }

    #[test]
    fn only_the_time_limit_says_the_check_did_not_finish() {
        for code in ["version_mismatch", "exit_unsuccessful", "spawn_failed", "answer_invalid", "payload_unavailable", "codex_metadata_closed", "codex_metadata_request_failed"] {
            assert!(!ran_out_of_time(code), "{code}");
        }
    }

    #[test]
    fn a_healthy_codex_that_is_too_slow_is_told_by_its_step_and_time() {
        assert_eq!(slow("0", "0", "0"), Ok(()));
        for (waits, step, code) in [
            (("5", "0", "0"), "version", "timed_out"),
            (("0", "5", "0"), "initialize", "codex_metadata_timeout"),
            (("0", "0", "5"), "model_list", "codex_metadata_timeout"),
            // No step is over the limit by itself: they share it.
            (("1.2", "1.2", "0"), "initialize", "codex_metadata_timeout"),
        ] {
            let failure = slow(waits.0, waits.1, waits.2).unwrap_err();
            assert_eq!((failure.step, failure.code.as_str(), failure.limit_ms), (step, code, 2000), "{waits:?}");
            assert!(ran_out_of_time(&failure.code));
            assert!(failure.trial_ms >= 2000 && failure.step_ms <= failure.trial_ms, "{failure:?}");
        }
    }
