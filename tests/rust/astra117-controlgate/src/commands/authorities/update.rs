use crate::update_backend_operations::BackendOperations;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub(crate) struct UpdateConfig {
    pub(crate) user_data_path: PathBuf,
}
pub(crate) struct ActivityGateState {
    pub(crate) backend: BackendOperations,
}
pub(crate) struct UpdateAuthorityImpl {
    pub(crate) config: UpdateConfig,
    pub(crate) activity: Mutex<ActivityGateState>,
}
impl UpdateAuthorityImpl {
    pub(crate) fn validate_backend_execution(
        &self,
        generation: &str,
        operation_id: &str,
        nonce: &str,
        run_id: &str,
        request_sha256: &str,
    ) -> bool {
        self.activity.lock().is_ok_and(|state| {
            state
                .backend
                .execution_is_live(generation, operation_id, nonce, run_id, request_sha256)
        })
    }
}
fn failure(error: &str) -> Value {
    json!({"ok":false,"error":error})
}
#[path = "../../../../../../desktop/src-tauri/src/commands/authorities/update_agent_turn_custody.rs"]
pub(crate) mod agent_turn_custody_control;

#[cfg(all(test, target_os = "linux"))]
mod native_tests {
    //! The journal's rule since cbb51b1479: an active turn is left alone while
    //! its owner lives, and is restored to its before-files exactly once after
    //! the owner died. The writer here is a real native process that escapes
    //! into its own session; the shell's guardian must reap it once its
    //! custodian is killed, so the restore is not overwritten afterwards.
    use super::agent_turn_custody_control::PrepareRequest;
    use super::*;
    use crate::agent_turn_custody::{CustodyBinding, CustodyRef};
    use crate::backend_owned_process::NativeSpawnRequest;
    use codevalanche_fs_journal::turn::TurnStore;
    use std::{
        collections::BTreeMap,
        fs,
        path::Path,
        process::{Child, Command, Stdio},
        sync::{atomic::AtomicBool, Arc},
        time::Instant,
    };
    const TURN: &str = "real-native-orphan";
    const FIXTURE_ENV: &str = "ASTRA117_NATIVE_CONTROL_FIXTURE";
    const THIS_TEST: &str = "commands::authorities::update::native_tests::a_turn_is_kept_while_its_owner_lives_and_restored_once_after_it_dies";
    fn authority(profile: &Path, generation: &str) -> UpdateAuthorityImpl {
        let mut backend = BackendOperations::default();
        backend.register_generation(generation).unwrap();
        UpdateAuthorityImpl {
            config: UpdateConfig {
                user_data_path: profile.into(),
            },
            activity: Mutex::new(ActivityGateState { backend }),
        }
    }
    fn wait(label: &str, mut condition: impl FnMut() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !condition() {
            assert!(Instant::now() < until, "timed out: {label}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    struct OwnedChild(Child);
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    struct Directory(PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn scope() -> CustodyBinding {
        crate::gate_tests::binding("old-native-generation")
    }
    /// The turn guardian is the real process supervisor binary, built here
    /// with the same cargo and target folder as this test.
    fn build_guardian() -> PathBuf {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../desktop/native/rust/process-supervisor/Cargo.toml");
        let output = Command::new(env!("CARGO"))
            .args(["build", "--bin", "codevalanche-process-supervisor", "--message-format=json", "--manifest-path"])
            .arg(&manifest)
            .stderr(Stdio::inherit())
            .output()
            .unwrap();
        assert!(output.status.success(), "the process supervisor must build");
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find_map(|message| {
                (message["target"]["name"] == "codevalanche-process-supervisor")
                    .then(|| message["executable"].as_str().map(PathBuf::from))
                    .flatten()
            })
            .expect("the supervisor executable")
    }
    fn alive(pid: u32) -> bool {
        Path::new(&format!("/proc/{pid}")).exists()
    }

    /// The custodian's part, played by this same test in a child process:
    /// it starts the turn for `ownerPid` and launches an escaping writer
    /// through the real native factory, then waits to be killed.
    fn play_custodian(raw: std::ffi::OsString) -> ! {
        let fixture: Value = serde_json::from_slice(raw.as_encoded_bytes()).unwrap();
        let root = PathBuf::from(fixture["root"].as_str().unwrap());
        let profile = PathBuf::from(fixture["profile"].as_str().unwrap());
        let owner = fixture["ownerPid"].as_u64().unwrap() as u32;
        let _ = super::agent_turn_custody_control::TEST_TURN_GUARDIAN
            .set(PathBuf::from(fixture["guardian"].as_str().unwrap()));
        let authority = authority(&profile, "old-native-generation");
        let binding = scope();
        let nonce = {
            let mut activity = authority.activity.lock().unwrap();
            let nonce = crate::gate_tests::reserve(&mut activity.backend, &binding);
            crate::gate_tests::execute(&mut activity.backend, &binding, &nonce);
            nonce
        };
        let prepared = authority.prepare_turn_custody(&PrepareRequest {
            generation: binding.generation.clone(),
            operation_id: binding.operation_id.clone(),
            permit_nonce: nonce.clone(),
            run_id: binding.run_id.clone(),
            request_sha256: binding.request_sha256.clone(),
            workspace_root: root.clone(),
            turn_id: TURN.into(),
            owner_pid: owner,
        });
        assert_eq!(prepared["ok"], true, "{prepared}");
        let custody: CustodyRef = serde_json::from_value(prepared["custody"].clone()).unwrap();
        TurnStore::open(&root, &profile)
            .unwrap()
            .begin_with_owner(TURN, 1, owner)
            .unwrap();
        let launch=NativeSpawnRequest {generation:binding.generation.clone(),operation_id:binding.operation_id.clone(),permit_nonce:nonce,run_id:binding.run_id.clone(),request_sha256:binding.request_sha256.clone(),agent_turn_custody:Some(custody.clone()),agent_turn_owner_pid:Some(owner),attempt_id:uuid::Uuid::new_v4(),executable:"/bin/sh".into(),args:vec!["-c".into(),"setsid /bin/sh -c 'echo $$ > writer.pid; printf agent > document.txt; rm delete.txt; printf binary > \"binäre bytes.bin\"; : > \"created file.txt\"; while :; do printf x >> document.txt; sleep 0.02; done' </dev/null >/dev/null 2>&1 & exit 0".into()],cwd:root.to_string_lossy().into_owned(),env:std::env::vars().collect::<BTreeMap<_,_>>(),custody_root:None};
        assert!(authority
            .activity
            .lock()
            .unwrap()
            .backend
            .begin_native_spawn(&launch, false)
            .is_ok());
        let creation = authority
            .create_turn_owned_process(&launch, Arc::new(AtomicBool::new(false)))
            .unwrap();
        assert!(
            !root.join("writer.pid").exists(),
            "the real factory stays suspended before native resume"
        );
        assert!(authority
            .activity
            .lock()
            .unwrap()
            .backend
            .attach_native_creation(&launch, creation.process.clone(), false));
        assert_eq!(
            authority
                .activity
                .lock()
                .unwrap()
                .backend
                .finish_native_creation(&launch, json!({"ok":true}))["ok"],
            true
        );
        creation.process.resume().unwrap();
        wait("real escaped writer", || {
            root.join("writer.pid").exists() && root.join("created file.txt").exists()
        });
        fs::write(profile.join("native-ready.json"),serde_json::to_vec(&json!({"writerPid":fs::read_to_string(root.join("writer.pid")).unwrap().trim().parse::<u32>().unwrap()})).unwrap()).unwrap();
        loop {
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_turn_is_kept_while_its_owner_lives_and_restored_once_after_it_dies() {
        if let Some(raw) = std::env::var_os(FIXTURE_ENV) {
            play_custodian(raw);
        }
        struct RestoreDirectory(PathBuf);
        impl Drop for RestoreDirectory {
            fn drop(&mut self) {
                let _ = std::env::set_current_dir(&self.0);
            }
        }
        let _restore = RestoreDirectory(std::env::current_dir().unwrap());
        std::env::set_current_dir(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .ancestors()
                .nth(3)
                .unwrap(),
        )
        .unwrap();
        let base =
            std::env::temp_dir().join(format!("astra117-real-native-{}", uuid::Uuid::new_v4()));
        let _directory = Directory(base.clone());
        let root = base.join("folder fără git");
        let profile = base.join("profile");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir(&profile).unwrap();
        fs::write(root.join("document.txt"), b"before exact\0\xff").unwrap();
        fs::write(root.join("delete.txt"), b"restore deleted").unwrap();
        fs::write(root.join("binäre bytes.bin"), [0, 255, 128, 1]).unwrap();
        let mut owner = OwnedChild(
            Command::new("sleep")
                .arg("600")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let owner_pid = owner.0.id();
        let fixture = json!({"root":root,"profile":profile,"ownerPid":owner_pid,"guardian":build_guardian()});
        let mut custodian = OwnedChild(
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", THIS_TEST, "--nocapture"])
                .env(FIXTURE_ENV, fixture.to_string())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        wait("real native factory ready", || {
            profile.join("native-ready.json").exists() || custodian.0.try_wait().unwrap().is_some()
        });
        if !profile.join("native-ready.json").exists() {
            use std::io::Read;
            let mut errors = String::new();
            custodian
                .0
                .stderr
                .as_mut()
                .unwrap()
                .read_to_string(&mut errors)
                .unwrap();
            panic!("real native factory failed: {errors}");
        }
        let ready: Value =
            serde_json::from_slice(&fs::read(profile.join("native-ready.json")).unwrap()).unwrap();
        let writer = ready["writerPid"].as_u64().unwrap() as u32;
        let turns = TurnStore::open(&root, &profile).unwrap();

        // 1. The owner lives: recovery leaves its turn and its files alone.
        let kept = turns.recover(2).unwrap();
        assert!(kept.interrupted.is_empty(), "{kept:?}");
        assert_eq!(kept.active, vec![TURN], "{kept:?}");
        assert_ne!(fs::read(root.join("document.txt")).unwrap(), b"before exact\0\xff");

        // The custodian dies; the guardian reaps the escaped writer. The
        // owner still lives, so the turn is still not touched.
        custodian.0.kill().unwrap();
        custodian.0.wait().unwrap();
        wait("guardian actually reaps escaped native writer", || !alive(writer));
        assert!(alive(owner_pid), "the turn's owner is still alive");
        let still_kept = turns.recover(3).unwrap();
        assert!(still_kept.interrupted.is_empty(), "{still_kept:?}");
        assert_eq!(still_kept.active, vec![TURN], "{still_kept:?}");
        assert!(root.join("created file.txt").exists());

        // 2. The owner dies: the turn goes back to its before-files, once.
        owner.0.kill().unwrap();
        owner.0.wait().unwrap();
        let recovered = turns.recover(4).unwrap();
        assert_eq!(recovered.interrupted, vec![TURN], "{recovered:?}");
        assert!(recovered.active.is_empty(), "{recovered:?}");
        assert_eq!(fs::read(root.join("document.txt")).unwrap(), b"before exact\0\xff");
        assert_eq!(fs::read(root.join("delete.txt")).unwrap(), b"restore deleted");
        assert_eq!(fs::read(root.join("binäre bytes.bin")).unwrap(), [0, 255, 128, 1]);
        assert!(!root.join("created file.txt").exists());
        assert!(!root.join("writer.pid").exists());

        // Nothing is replayed a second time, and the restore stays put.
        fs::write(root.join("document.txt"), b"written after the restore").unwrap();
        let again = turns.recover(5).unwrap();
        assert!(again.interrupted.is_empty() && again.active.is_empty() && again.completed.is_empty(), "{again:?}");
        assert_eq!(fs::read(root.join("document.txt")).unwrap(), b"written after the restore");
    }
}
