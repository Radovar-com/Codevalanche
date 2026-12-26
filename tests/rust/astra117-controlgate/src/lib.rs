//! Runs the shell's actual gate and owned-process implementation without its UI runtime.
#![cfg(not(windows))]
#![allow(dead_code)]

#[path = "../../../../desktop/src-tauri/src/contained_process.rs"]
mod contained_process;
// The shell reaches the process tree through `crate::platform::process_tree`
// (src-tauri/src/platform.rs); the same alias, nothing substituted.
mod platform {
    pub(crate) use crate::contained_process as process_tree;
}

// BackendOwnedProcess's compile-time capacity assertion needs the shell control
// lane width. No authorization or process behavior is substituted here.
mod proxy {
    pub(crate) const LIFECYCLE_CONCURRENCY: usize = 8;
}

#[path = "../../../../desktop/src-tauri/src/commands/authorities/agent_turn_custody.rs"]
pub(crate) mod agent_turn_custody;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/backend_owned_process.rs"]
pub(crate) mod backend_owned_process;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/update_backend_operations.rs"]
pub(crate) mod update_backend_operations;

mod bootstrap {
    pub(crate) fn packaged_resources_dir() -> Option<std::path::PathBuf> {
        None
    }
}
mod commands {
    pub(crate) mod authorities {
        pub(crate) use crate::{agent_turn_custody, backend_owned_process};
        pub(crate) mod update;
    }
}

#[cfg(test)]
mod gate_tests {
    use super::agent_turn_custody::CustodyBinding;
    use super::backend_owned_process::NativeSpawnRequest;
    use super::update_backend_operations::{
        BackendOperations, OperationCommand, OperationOrigin, OperationPhase, OperationRequest,
        OperationScope,
    };
    use serde_json::Value;
    use std::collections::BTreeMap;

    pub(crate) fn binding(generation: &str) -> CustodyBinding {
        CustodyBinding {
            generation: generation.into(),
            operation_id: "operation-1".into(),
            run_id: "run-1".into(),
            request_sha256: "a".repeat(64),
        }
    }
    pub(crate) fn reserve(operations: &mut BackendOperations, binding: &CustodyBinding) -> String {
        let (reserved, _) = operations.apply(
            &OperationRequest {
                protocol_version: 1,
                generation: binding.generation.clone(),
                operation_id: binding.operation_id.clone(),
                sequence: 0,
                command: OperationCommand::ReserveRun {
                    scope: OperationScope {
                        tenant_id: "tenant".into(),
                        user_id: "user".into(),
                        workspace_id: "workspace".into(),
                        conversation_id: "conversation".into(),
                        origin: OperationOrigin::Studio,
                        admission_request_id: "admission".into(),
                        request_sha256: binding.request_sha256.clone(),
                    },
                    run_id: binding.run_id.clone(),
                    journal_log_id: "journal".into(),
                },
            },
            false,
        );
        assert_eq!(reserved["ok"], true, "{reserved}");
        reserved["permitNonce"]
            .as_str()
            .expect("actual native permit")
            .to_owned()
    }
    pub(crate) fn execute(
        operations: &mut BackendOperations,
        binding: &CustodyBinding,
        nonce: &str,
    ) {
        let (answer, _) = operations.apply(
            &OperationRequest {
                protocol_version: 1,
                generation: binding.generation.clone(),
                operation_id: binding.operation_id.clone(),
                sequence: 1,
                command: OperationCommand::Phase {
                    permit_nonce: nonce.into(),
                    phase: OperationPhase::Executing,
                },
            },
            false,
        );
        assert_eq!(answer["ok"], true, "{answer}");
    }
    #[test]
    fn a_restarted_shell_can_seal_a_closed_old_scope_without_its_lost_operation_record() {
        let old_scope = binding("old-shell-generation");
        let mut old_shell = BackendOperations::default();
        old_shell
            .register_generation("old-shell-generation")
            .unwrap();
        let old_nonce = reserve(&mut old_shell, &old_scope);
        execute(&mut old_shell, &old_scope, &old_nonce);
        assert!(old_shell.execution_is_live(
            &old_scope.generation,
            &old_scope.operation_id,
            &old_nonce,
            &old_scope.run_id,
            &old_scope.request_sha256
        ));
        drop(old_shell);
        let mut restarted = BackendOperations::default();
        restarted
            .register_generation("new-shell-generation")
            .unwrap();
        assert!(restarted.custody_can_seal(&binding("old-shell-generation"), None),
            "a dead shell's revoked generation cannot gain an execution permit; independent immutable tree closure may settle its custody");
        assert!(
            !restarted.custody_can_seal(&binding("new-shell-generation"), None),
            "a missing current operation is not proof that its producer has finished"
        );
        assert!(!restarted.execution_is_live(
            &old_scope.generation,
            &old_scope.operation_id,
            &old_nonce,
            &old_scope.run_id,
            &old_scope.request_sha256
        ));
        let (replay, _) = restarted.apply(
            &OperationRequest {
                protocol_version: 1,
                generation: old_scope.generation,
                operation_id: old_scope.operation_id,
                sequence: 2,
                command: OperationCommand::Renew {
                    permit_nonce: old_nonce,
                },
            },
            false,
        );
        assert_eq!(replay["ok"], false, "{replay}");
        let fresh = binding("new-shell-generation");
        let fresh_nonce = reserve(&mut restarted, &fresh);
        execute(&mut restarted, &fresh, &fresh_nonce);
        assert!(restarted.execution_is_live(
            &fresh.generation,
            &fresh.operation_id,
            &fresh_nonce,
            &fresh.run_id,
            &fresh.request_sha256
        ));
    }
    #[test]
    fn a_current_live_producer_requires_its_fresh_nonce_and_complete_scope() {
        let mut operations = BackendOperations::default();
        operations.register_generation("generation").unwrap();
        let scoped = binding("generation");
        let nonce = reserve(&mut operations, &scoped);
        execute(&mut operations, &scoped, &nonce);
        assert!(!operations.custody_can_seal(&scoped, None));
        assert!(!operations.custody_can_seal(&scoped, Some("forged")));
        assert!(operations.custody_can_seal(&scoped, Some(&nonce)));
        let mut wrong = scoped.clone();
        wrong.request_sha256 = "b".repeat(64);
        assert!(!operations.custody_can_seal(&wrong, Some(&nonce)));
        wrong = scoped.clone();
        wrong.run_id = "different-run".into();
        assert!(!operations.custody_can_seal(&wrong, Some(&nonce)));
    }
    #[test]
    fn pending_native_creation_blocks_seal_even_with_the_current_permit() {
        let mut operations = BackendOperations::default();
        operations.register_generation("generation").unwrap();
        let scoped = binding("generation");
        let nonce = reserve(&mut operations, &scoped);
        execute(&mut operations, &scoped, &nonce);
        let spawn = NativeSpawnRequest {
            generation: scoped.generation.clone(),
            operation_id: scoped.operation_id.clone(),
            permit_nonce: nonce.clone(),
            run_id: scoped.run_id.clone(),
            request_sha256: scoped.request_sha256.clone(),
            agent_turn_custody: None,
            agent_turn_owner_pid: None,
            custody_root: None,
            attempt_id: uuid::Uuid::new_v4(),
            executable: "/bin/sh".into(),
            args: vec!["-c".into(), "exit 0".into()],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: BTreeMap::new(),
        };
        assert!(operations.begin_native_spawn(&spawn, false).is_ok());
        assert!(!operations.custody_can_seal(&scoped, Some(&nonce)));
        operations
            .register_generation("replacement-generation")
            .unwrap();
        assert!(
            !operations.custody_can_seal(&scoped, None),
            "an old known creation still in flight must not be bypassed"
        );
        assert!(!operations.execution_is_live(
            &scoped.generation,
            &scoped.operation_id,
            &nonce,
            &scoped.run_id,
            &scoped.request_sha256
        ));
        assert_eq!(
            operations.finish_native_creation(&spawn, Value::Null),
            Value::Null
        );
        assert!(operations.custody_can_seal(&scoped, Some(&nonce)));
    }
}
