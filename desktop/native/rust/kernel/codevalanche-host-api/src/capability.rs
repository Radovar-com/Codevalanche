//! Capability names, and the mapping from a request to the capability it needs.
//!
//! The host starts with nothing granted. A capability is a name the launcher
//! puts on the command line, and every request is checked against the granted
//! set **before** it is acted on — never after, and never by the handler
//! itself. Putting the check in the handler is how one handler ends up missing
//! it.
//!
//! Granularity is by *effect*, not by module. `WorkspaceRead` and
//! `WorkspaceWrite` are separate because a host that may plan a mutation and a
//! host that may perform one are genuinely different trust levels; `TextCompute`
//! is one capability because diffing and searching an in-memory string have the
//! same (nil) authority.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::request::HostRequest;

/// A named authority the launcher may grant to a host process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KernelCapability {
    /// Pure computation over caller-supplied strings. Touches nothing.
    TextCompute,
    /// Read files under the session root.
    WorkspaceRead,
    /// Mutate files under the session root.
    WorkspaceWrite,
    /// Walk and index the session root.
    IndexRead,
    /// Inspect executable paths and run fixed read-only version probes.
    SystemInspect,
}

impl KernelCapability {
    /// The wire spelling, identical to the serde representation and to what a
    /// launcher writes on the command line.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TextCompute => "text_compute",
            Self::WorkspaceRead => "workspace_read",
            Self::WorkspaceWrite => "workspace_write",
            Self::IndexRead => "index_read",
            Self::SystemInspect => "system_inspect",
        }
    }

    /// Every capability, so a launcher can enumerate them and a test can prove
    /// the parser and the printer agree on all of them.
    pub const ALL: [Self; 5] = [
        Self::TextCompute,
        Self::WorkspaceRead,
        Self::WorkspaceWrite,
        Self::IndexRead,
        Self::SystemInspect,
    ];

    /// Parses a wire name. Unknown names are `None` — a launcher typo must fail
    /// loudly at startup rather than silently granting nothing and producing a
    /// host that refuses everything for no visible reason.
    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|candidate| candidate.as_str() == raw)
    }

    /// True when this capability permits a side effect outside the process.
    ///
    /// Used by the host to decide what to print in its identity banner: a host
    /// with any mutating capability says so, so an operator reading a log can
    /// see at a glance whether that process could have written anything.
    pub const fn is_mutating(self) -> bool {
        matches!(self, Self::WorkspaceWrite)
    }
}

impl fmt::Display for KernelCapability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The capability a request requires.
///
/// Total by construction: adding a request variant without adding it here is a
/// non-exhaustive match, which is a compile error. That is the whole reason
/// this is a `match` rather than a lookup table — a table can be incomplete and
/// still compile, and an incomplete authorization table fails open.
pub const fn required_capability(request: &HostRequest) -> KernelCapability {
    match request {
        HostRequest::ModelsCatalog { .. }
        | HostRequest::DesktopHealthRead { .. }
        | HostRequest::DesktopVisualFrameRead { .. }
        | HostRequest::TextDiff { .. }
        | HostRequest::TextFormatPatch { .. }
        | HostRequest::TextApplyPatch { .. }
        | HostRequest::TextSearch { .. }
        | HostRequest::TextSearchBatch { .. }
        | HostRequest::TextApplyEdits { .. }
        | HostRequest::TextResolvePatchTarget { .. }
        | HostRequest::TextReplace { .. } => KernelCapability::TextCompute,

        HostRequest::DesktopReleaseHistoryRead { .. }
        | HostRequest::WorkspaceRead { .. }
        | HostRequest::StudioAppUiStateRead { .. }
        | HostRequest::DesktopFeatureFlagsRead { .. }
        | HostRequest::DesktopThirdPartyNoticesRead { .. }
        | HostRequest::DesktopArchiveConversations { .. }
        | HostRequest::DesktopTerminalShellsRead { .. }
        | HostRequest::DesktopBootTimeline { .. }
        | HostRequest::WorkspaceStat { .. }
        // Named after the text family, classified by its effect: it opens a
        // file. Granularity here is by effect and not by module, so a host
        // granted only `text_compute` -- documented as "Touches nothing" --
        // must not be able to reach the filesystem through the patch-target
        // seam. The resolution it answers with carries a slice of the file,
        // which makes the weaker classification a read primitive and not a
        // paperwork question.
        | HostRequest::TextResolvePatchTargetInFile { .. }
        | HostRequest::WorkspacePlan { .. }
        | HostRequest::WorkspaceEvaluatePolicy { .. } => KernelCapability::WorkspaceRead,

        HostRequest::AiUsageRead { .. }
        | HostRequest::UsageProfileRead { .. }
        | HostRequest::WorkspaceApply { .. }
        | HostRequest::StudioAppUiStateWrite { .. }
        | HostRequest::DesktopFeatureFlagsWrite { .. }
        | HostRequest::DesktopDiskCleanup { .. }
        | HostRequest::DesktopDiagnosticPack { .. }
        | HostRequest::WorkspaceRecover { .. }
        | HostRequest::WorkspaceTurn { .. }
        | HostRequest::FsBorrowOffer { .. }
        | HostRequest::FsBorrowCommit { .. }
        | HostRequest::FsLocalPrefixCacheCommit(_)
        | HostRequest::FsWriteAtomic { .. }
        | HostRequest::FsSweepAtomicTemps { .. }
        | HostRequest::FsLockTryAcquire { .. }
        | HostRequest::FsLockHeartbeat { .. }
        | HostRequest::FsLockRelease { .. } => {
            KernelCapability::WorkspaceWrite
        }

        HostRequest::CliQualify { .. } => KernelCapability::SystemInspect,

        HostRequest::IndexWalk { .. }
        | HostRequest::IndexRefresh { .. }
        | HostRequest::IndexGrep { .. }
        | HostRequest::IndexCandidates { .. }
        | HostRequest::IndexConversationSearch { .. }
        | HostRequest::IndexSymbols { .. } => KernelCapability::IndexRead,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_capability_round_trips_through_its_wire_name() {
        for capability in KernelCapability::ALL {
            let name = capability.as_str();
            assert_eq!(KernelCapability::parse(name), Some(capability), "for {name}");
            let json = serde_json::to_string(&capability).expect("serialize");
            assert_eq!(json, format!("\"{name}\""), "serde must match as_str for {name}");
        }
    }

    #[test]
    fn an_unknown_capability_name_is_rejected_rather_than_ignored() {
        assert_eq!(KernelCapability::parse("workspace-write"), None);
        assert_eq!(KernelCapability::parse("WORKSPACE_WRITE"), None);
        assert_eq!(KernelCapability::parse(""), None);
        assert_eq!(KernelCapability::parse("admin"), None);
    }

    #[test]
    fn exactly_the_workspace_write_capability_is_mutating() {
        let mutating: Vec<&str> = KernelCapability::ALL
            .into_iter()
            .filter(|capability| capability.is_mutating())
            .map(KernelCapability::as_str)
            .collect();
        assert_eq!(mutating, vec!["workspace_write"]);
    }

    #[test]
    fn a_read_capability_never_authorizes_a_write_request() {
        use std::path::PathBuf;
        let apply = HostRequest::WorkspaceApply {
            batch: serde_json::Value::Null,
            root: PathBuf::from("/tmp/x"),
            now_ms: 0,
        };
        assert_eq!(required_capability(&apply), KernelCapability::WorkspaceWrite);
        let read = HostRequest::WorkspaceRead { root: PathBuf::from("/tmp/x"), path: "a".into() };
        assert_eq!(required_capability(&read), KernelCapability::WorkspaceRead);
        assert_ne!(required_capability(&apply), required_capability(&read));
    }

    #[test]
    fn desktop_migration_requests_use_workspace_effect_capabilities() {
        for (wire, expected) in [
            (serde_json::json!({ "type": "desktopFeatureFlagsRead", "flagsPath": null, "environmentOverride": null, "remotelyDisabled": false }), KernelCapability::WorkspaceRead),
            (serde_json::json!({ "type": "desktopFeatureFlagsWrite", "flagsPath": null, "environmentOverride": null, "remotelyDisabled": false, "body": "{}" }), KernelCapability::WorkspaceWrite),
            (serde_json::json!({ "type": "desktopThirdPartyNoticesRead", "cwd": "/app" }), KernelCapability::WorkspaceRead),
            (serde_json::json!({ "type": "desktopArchiveConversations", "input": {} }), KernelCapability::WorkspaceRead),
        ] {
            let request: HostRequest = serde_json::from_value(wire).expect("known request");
            assert_eq!(required_capability(&request), expected);
        }
    }

    #[test]
    fn applying_in_memory_text_edits_requires_only_text_compute() {
        let request = HostRequest::TextApplyEdits { subject: "abc".into(), edits: vec![] };
        assert_eq!(required_capability(&request), KernelCapability::TextCompute);
    }
}
