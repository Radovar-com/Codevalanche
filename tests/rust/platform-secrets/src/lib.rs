// The real custody/store/ACL modules, from their owner crate, compiled on POSIX; no webview.
pub use codevalanche_native_secret_store::{platform, private_acl, secrets_custody, secrets_store};
#[cfg(test)]
mod tests {
    use codevalanche_account_credential_authority::{execute, Request};
    #[test]
    fn native_secret_requests_reject_invalid_payload_before_touching_the_keyring() {
        let request: Request = serde_json::from_value(serde_json::json!({
            "operation": "secretProtect", "userDataPath": std::env::temp_dir(),
            "payload": ["fixture-secret", 7]
        }))
        .unwrap();
        assert_eq!(
            execute(request).unwrap_err(),
            "secret_custody_payload_invalid"
        );
    }
    #[test]
    fn an_empty_native_batch_needs_no_key_or_daemon() {
        for operation in ["secretProtect", "secretUnprotect", "secretUnprotectEach"] {
            let request: Request = serde_json::from_value(serde_json::json!({
                "operation": operation, "userDataPath": std::env::temp_dir(), "payload": []
            }))
            .unwrap();
            let response = execute(request).expect("empty batch does not need native custody");
            assert!(response.ok);
            assert_eq!(response.data["values"], serde_json::json!([]));
        }
    }

    #[cfg(unix)]
    #[test]
    fn store_writers_wait_for_the_posix_transaction_lock() {
        use crate::secrets_store::{read_store, write_store, StoredSecret};
        use std::fs::OpenOptions;
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let profile = Arc::new(tempfile::tempdir().expect("private profile"));
        let entry = |value| StoredSecret::new("anthropic".into(), vec![value], None);
        let store = write_store(profile.path(), &[entry(1)]).expect("initial store");
        let original = std::fs::read(&store).expect("initial bytes");
        let held = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .open(store.parent().unwrap().join(".secrets-write.lock"))
            .expect("transaction lock");
        assert_eq!(unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX) }, 0);
        let (started, ready) = mpsc::channel();
        let (finished, result) = mpsc::channel();
        let writer_profile = Arc::clone(&profile);
        let writer = std::thread::spawn(move || {
            started.send(()).unwrap();
            finished
                .send(write_store(writer_profile.path(), &[entry(2)]))
                .unwrap();
        });
        ready
            .recv_timeout(Duration::from_secs(2))
            .expect("writer started");
        let premature = result.recv_timeout(Duration::from_millis(150));
        assert!(
            matches!(premature, Err(mpsc::RecvTimeoutError::Timeout)),
            "writer bypassed the held transaction lock: {premature:?}"
        );
        assert_eq!(
            std::fs::read(&store).expect("old store while locked"),
            original
        );
        drop(held);
        result
            .recv_timeout(Duration::from_secs(2))
            .expect("writer unblocked")
            .expect("write store");
        writer.join().expect("writer completed");
        assert_eq!(
            read_store(profile.path())
                .expect("new store after release")
                .len(),
            1
        );
        assert_ne!(std::fs::read(&store).expect("new store bytes"), original);
    }

    #[cfg(unix)]
    #[test]
    fn repeated_parallel_replacements_keep_permission_verification_stable() {
        use crate::secrets_store::{read_store, write_store, StoredSecret};
        use std::sync::{Arc, Barrier};

        let profile = Arc::new(tempfile::tempdir().expect("profile"));
        write_store(
            profile.path(),
            &[StoredSecret::new("anthropic".into(), vec![0], None)],
        )
        .expect("initial target");
        let start = Arc::new(Barrier::new(8));
        let writers = (0..8)
            .map(|writer| {
                let profile = Arc::clone(&profile);
                let start = Arc::clone(&start);
                std::thread::spawn(move || {
                    let mut failures = Vec::new();
                    for round in 0..64 {
                        start.wait();
                        if let Err(error) = write_store(
                            profile.path(),
                            &[StoredSecret::new(
                                "anthropic".into(),
                                vec![writer, round],
                                None,
                            )],
                        ) {
                            failures.push(error);
                        }
                    }
                    failures
                })
            })
            .collect::<Vec<_>>();
        let failures = writers
            .into_iter()
            .flat_map(|writer| writer.join().expect("writer completed"))
            .collect::<Vec<_>>();
        assert!(
            failures.is_empty(),
            "concurrent transaction failures: {failures:?}"
        );
        assert_eq!(
            read_store(profile.path()).expect("whole final store").len(),
            1
        );
    }
}
