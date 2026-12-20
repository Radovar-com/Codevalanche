use crate::{ProjectsError, WebResult};
use codevalanche_preview_node::{
    discover_with_cancellation, NodeDiscoveryInput, NodeStatus, PreviewFramework,
};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodePurpose {
    PreviewVite,
    PreviewNext,
    PreviewAngular,
    SiteBuild,
}
#[derive(Clone, Debug)]
pub struct NodeRuntime {
    pub executable: PathBuf,
    pub version: String,
    pub managed: bool,
    pub env: BTreeMap<String, String>,
}
pub trait NodeRuntimeProvider: Send + Sync {
    fn resolve(&self, purpose: NodePurpose, cancelled: &AtomicBool) -> WebResult<NodeRuntime>;
}
/// The person's own Node, found on their machine. No Node is downloaded or
/// bundled for their project (L9).
pub struct HumanNodeProvider {
    pub input: NodeDiscoveryInput,
}
impl NodeRuntimeProvider for HumanNodeProvider {
    fn resolve(&self, purpose: NodePurpose, cancelled: &AtomicBool) -> WebResult<NodeRuntime> {
        if cancelled.load(Ordering::Acquire) {
            return Err(ProjectsError::new(
                409,
                "process_cancelled",
                "The Node runtime request was cancelled.",
            ));
        }
        let mut input = self.input.clone();
        input.framework = match purpose {
            NodePurpose::PreviewNext => PreviewFramework::Next,
            _ => PreviewFramework::Vite,
        };
        let result = discover_with_cancellation(&input, cancelled);
        if result.status == NodeStatus::Ready {
            if let (Some(path), Some(version)) = (result.executable_path, result.version) {
                let env = input
                    .env
                    .into_iter()
                    .filter(|(key, _)| {
                        !matches!(
                            key.to_ascii_uppercase().as_str(),
                            "NODE_OPTIONS"
                                | "NODE_PATH"
                                | "NODE_REPL_EXTERNAL_MODULE"
                                | "BASH_ENV"
                                | "ENV"
                                | "LD_PRELOAD"
                                | "DYLD_INSERT_LIBRARIES"
                        )
                    })
                    .collect();
                return Ok(NodeRuntime {
                    executable: PathBuf::from(path),
                    version,
                    managed: false,
                    env,
                });
            }
        }
        if result.status == NodeStatus::Cancelled || cancelled.load(Ordering::Acquire) {
            return Err(ProjectsError::new(409, "process_cancelled", result.message));
        }
        let code = match result.status {
            NodeStatus::Incompatible => "node_runtime_incompatible",
            NodeStatus::Unreadable => "node_runtime_unreadable",
            _ => "node_runtime_missing",
        };
        Err(ProjectsError::new(409, code, result.message))
    }
}
