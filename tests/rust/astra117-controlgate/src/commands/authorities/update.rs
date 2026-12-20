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
    use super::agent_turn_custody_control::{PrepareRequest, ProveRequest};
    use super::*;
    use crate::agent_turn_custody::{CustodyBinding, CustodyRef};
    use crate::backend_owned_process::NativeSpawnRequest;
    use codevalanche_fs_journal::turn::{TurnCustodyProofToken, TurnStore};
    use std::{
        collections::BTreeMap,
        fs,
        path::Path,
        process::{Child, Command, Stdio},
        sync::{atomic::AtomicBool, Arc},
        time::Instant,
    };
    const TURN: &str = "real-native-orphan";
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

    #[test]
    #[ignore = "owned native custodian subprocess fixture"]
    fn real_native_custodian_fixture() {
        let Some(raw) = std::env::var_os("ASTRA117_NATIVE_CONTROL_FIXTURE") else {
            return;
        };
        let fixture: Value = serde_json::from_slice(raw.as_encoded_bytes()).unwrap();
        let root = PathBuf::from(fixture["root"].as_str().unwrap());
        let profile = PathBuf::from(fixture["profile"].as_str().unwrap());
        let owner = fixture["ownerPid"].as_u64().unwrap() as u32;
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
        let kernel_ref = serde_json::from_value(serde_json::to_value(&custody).unwrap()).unwrap();
        TurnStore::open(&root, &profile)
            .unwrap()
            .begin_with_custody(TURN, 1, owner, vec![kernel_ref])
            .unwrap();
        let launch=NativeSpawnRequest {generation:binding.generation.clone(),operation_id:binding.operation_id.clone(),permit_nonce:nonce,run_id:binding.run_id.clone(),request_sha256:binding.request_sha256.clone(),agent_turn_custody:Some(custody.clone()),agent_turn_owner_pid:Some(owner),attempt_id:uuid::Uuid::new_v4(),executable:"/bin/sh".into(),args:vec!["-c".into(),"setsid /bin/sh -c 'echo $$ > writer.pid; printf agent > document.txt; rm delete.txt; printf binary > \"binäre bytes.bin\"; : > \"created file.txt\"; while :; do printf x >> document.txt; sleep 0.02; done' </dev/null >/dev/null 2>&1 & exit 0".into()],cwd:root.to_string_lossy().into_owned(),env:std::env::vars().collect::<BTreeMap<_,_>>()};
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
        fs::write(profile.join("native-ready.json"),serde_json::to_vec(&json!({"custody":custody,"writerPid":fs::read_to_string(root.join("writer.pid")).unwrap().trim().parse::<u32>().unwrap()})).unwrap()).unwrap();
        loop {
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn real_native_custodian_sigkill_recovers_after_full_tree_closure_while_logical_owner_survives()
    {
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
        let actor = OwnedChild(
            Command::new("node")
                .args(["-e", "setInterval(()=>{},1000)"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let fixture = json!({"root":root,"profile":profile,"ownerPid":actor.0.id()});
        let mut custodian = OwnedChild(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "commands::authorities::update::native_tests::real_native_custodian_fixture",
                    "--ignored",
                    "--nocapture",
                ])
                .env("ASTRA117_NATIVE_CONTROL_FIXTURE", fixture.to_string())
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
        let reference: CustodyRef = serde_json::from_value(ready["custody"].clone()).unwrap();
        let writer = ready["writerPid"].as_u64().unwrap() as i32;
        let replacement = authority(&profile, "replacement-native-generation");
        let prove = || {
            replacement.prove_turn_custody(&ProveRequest {
                workspace_root: root.clone(),
                turn_id: reference.turn_id.clone(),
                binding: scope(),
                seal_current: false,
                permit_nonce: None,
            })
        };
        assert_eq!(
            prove()["ok"],
            false,
            "a live escaped writer cannot be certified closed"
        );
        let turns = TurnStore::open(&root, &profile).unwrap();
        let denied = turns.recover(2).unwrap();
        assert!(denied.interrupted.is_empty());
        assert_ne!(
            fs::read(root.join("document.txt")).unwrap(),
            b"before exact\0\xff"
        );
        custodian.0.kill().unwrap();
        custodian.0.wait().unwrap();
        wait("guardian actually reaps escaped native writer", || {
            !Path::new(&format!("/proc/{writer}")).exists()
        });
        assert!(
            Path::new(&format!("/proc/{}", actor.0.id())).exists(),
            "logical provider owner remains alive"
        );
        let mut proof = prove();
        wait("durable native closure proof", || {
            if proof["ok"] == true {
                return true;
            }
            proof = prove();
            proof["ok"] == true
        });
        assert_eq!(proof["ok"], true, "{proof}");
        assert_eq!(proof["ownerDead"], false);
        assert_eq!(proof["proof"]["producerRevoked"], true);
        let token = TurnCustodyProofToken {
            turn_id: reference.turn_id,
            proof_token: proof["proof"]["proofToken"].as_str().unwrap().into(),
        };
        turns.authorize_custody(TURN, &[token], 3).unwrap();
        let recovered = turns.recover(4).unwrap();
        assert_eq!(recovered.interrupted,vec![TURN],"sealed old native generation can recover despite its surviving logical owner: {recovered:?}");
        assert_eq!(
            fs::read(root.join("document.txt")).unwrap(),
            b"before exact\0\xff"
        );
        assert_eq!(
            fs::read(root.join("delete.txt")).unwrap(),
            b"restore deleted"
        );
        assert_eq!(
            fs::read(root.join("binäre bytes.bin")).unwrap(),
            [0, 255, 128, 1]
        );
        assert!(!root.join("created file.txt").exists());
        assert!(!root.join("writer.pid").exists());
    }
}
