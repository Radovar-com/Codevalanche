//! The only credential read by this probe is the fresh UUID target it creates.
#[cfg(windows)]
mod windows {
    use codevalanche_conversations::{
        http::Request,
        voice::{
            CloudKeys, CloudResolution, CloudTargetOwner, VoiceAuthorization, VoiceConfig,
            VoiceHost, VoiceOwners,
        },
        Context, Error, ProjectsContext, Result,
    };
    use std::{
        collections::BTreeMap,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_SESSION,
        CRED_TYPE_GENERIC,
    };
    struct Credential {
        target: Vec<u16>,
        secret: String,
        reads: AtomicUsize,
    }
    impl Credential {
        fn create() -> Self {
            let target = format!("Codevalanche.FN4.Test.{}", uuid::Uuid::new_v4())
                .encode_utf16()
                .chain(Some(0))
                .collect::<Vec<_>>();
            let secret = format!("synthetic-{}", uuid::Uuid::new_v4());
            let mut value: CREDENTIALW = unsafe { std::mem::zeroed() };
            value.Type = CRED_TYPE_GENERIC;
            value.TargetName = target.as_ptr() as _;
            value.Persist = CRED_PERSIST_SESSION;
            value.CredentialBlobSize = secret.len() as _;
            value.CredentialBlob = secret.as_ptr() as _;
            assert_ne!(
                unsafe { CredWriteW(&value, 0) },
                0,
                "isolated CredWriteW failed: {}",
                std::io::Error::last_os_error()
            );
            Self {
                target,
                secret,
                reads: AtomicUsize::new(0),
            }
        }
        fn read(&self) -> String {
            let mut value = std::ptr::null_mut();
            assert_ne!(
                unsafe { CredReadW(self.target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut value) },
                0,
                "own synthetic CredReadW failed"
            );
            let result = unsafe {
                let credential = &*value;
                String::from_utf8(
                    std::slice::from_raw_parts(
                        credential.CredentialBlob,
                        credential.CredentialBlobSize as usize,
                    )
                    .to_vec(),
                )
                .unwrap()
            };
            unsafe { CredFree(value.cast()) };
            self.reads.fetch_add(1, Ordering::SeqCst);
            result
        }
    }
    impl Drop for Credential {
        fn drop(&mut self) {
            assert_ne!(
                unsafe { CredDeleteW(self.target.as_ptr(), CRED_TYPE_GENERIC, 0) },
                0,
                "own synthetic credential cleanup failed"
            );
        }
    }
    impl CloudTargetOwner for Credential {
        fn keys(&self, _: &Context) -> Result<CloudKeys> {
            Ok(CloudKeys {
                groq: true,
                openai: false,
            })
        }
        fn resolve(&self, ctx: &Context, route: &str, _: &str) -> Result<CloudResolution> {
            assert_eq!(ctx.projects.owner_id, "fixture-owner");
            assert_eq!(route, "groq");
            Ok(CloudResolution::Available {
                provider_id: "groq".into(),
                target: codevalanche_voice::transcription::Target {
                    base_url: "http://127.0.0.1:9/v1".into(),
                    model: "whisper-fixture".into(),
                    api_key: Some(self.read()),
                    label: "Synthetic credential probe".into(),
                    timeout_ms: Some(1000),
                },
            })
        }
    }
    struct Auth(bool);
    impl VoiceAuthorization for Auth {
        fn authorize(&self, _: &Context, action: &str) -> Result<()> {
            assert_eq!(action, "agent.run");
            if self.0 {
                Ok(())
            } else {
                Err(Error::new(403, "", "Voice access denied."))
            }
        }
    }
    #[test]
    fn actual_credential_manager_owner_read_is_after_authorization_and_never_returned() {
        let root = std::path::PathBuf::from(
            std::env::var_os("FN4_TEST_ROOT")
                .expect("set FN4_TEST_ROOT to the isolated fixture directory"),
        );
        assert!(root.is_absolute());
        let temp = tempfile::tempdir_in(root).unwrap();
        let credential = Credential::create();
        let ctx = Context::new(ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "fixture-tenant".into(),
            owner_id: "fixture-owner".into(),
            now: "2026-10-29T00:00:00.000Z".into(),
            authorization: None,
        });
        let host = VoiceHost::new(VoiceConfig::for_profile(
            ctx.projects.profile_dir.clone(),
            temp.path().join("unused-onnxruntime.dll"),
        ))
        .unwrap();
        let query = BTreeMap::new();
        let headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        let request = Request {
            method: "POST",
            path: "/api/codevalanche-desktop/voice/transcribe",
            query: &query,
            headers: &headers,
            body: br#"{"action":"warm","route":"groq","modelId":"groq:fixture","fallback":false}"#,
        };
        let denied = host
            .handle(
                &ctx,
                &request,
                &AtomicBool::new(false),
                &VoiceOwners {
                    authorization: &Auth(false),
                    cloud: Some(&credential),
                    dialogue: None,
                },
            )
            .unwrap_err();
        assert_eq!(denied.status, 403);
        assert_eq!(credential.reads.load(Ordering::SeqCst), 0);
        let answer = host
            .handle(
                &ctx,
                &request,
                &AtomicBool::new(false),
                &VoiceOwners {
                    authorization: &Auth(true),
                    cloud: Some(&credential),
                    dialogue: None,
                },
            )
            .unwrap();
        assert_eq!(answer.status, 200);
        let json: serde_json::Value = serde_json::from_slice(&answer.body).unwrap();
        assert_eq!(json["warm"], true);
        assert_eq!(credential.reads.load(Ordering::SeqCst), 1);
        assert!(!String::from_utf8_lossy(&answer.body).contains(&credential.secret));
        assert!(!ctx.projects.profile_dir.exists());
        host.dispose().unwrap();
    }
}
