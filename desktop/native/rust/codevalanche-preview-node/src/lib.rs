//! Caller-scoped discovery of a human-installed Node.js for project previews.
//!
//! Only explicitly supplied executable candidates and absolute PATH entries are
//! searched. There is no application-runtime fallback, profile, credential,
//! registry, shell or home-directory discovery. A successful result establishes
//! the declared framework baseline, not every project's `engines.node` range.
#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

mod messages;
mod platform;
use platform::Platform;

const MAX_CANDIDATES: usize = 32;
const MAX_PROBE_OUTPUT: usize = 256;
const DISCOVERY_BUDGET: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewFramework {
    Vite,
    Next,
}

/// Versioned policy scopes are deliberate: newer/older framework releases may
/// require another policy, and project-specific engine constraints still apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeCompatibilityPolicy {
    Vite7And8,
    Next16,
}
impl PreviewFramework {
    fn policy(self) -> NodeCompatibilityPolicy {
        match self {
            Self::Vite => NodeCompatibilityPolicy::Vite7And8,
            Self::Next => NodeCompatibilityPolicy::Next16,
        }
    }
}
impl NodeCompatibilityPolicy {
    pub fn requirement(self) -> &'static str {
        match self {
            Self::Vite7And8 => "^20.19.0 || >=22.12.0",
            Self::Next16 => ">=20.9.0",
        }
    }
    pub fn source(self) -> &'static str {
        match self {
            Self::Vite7And8 => "https://vite.dev/blog/announcing-vite8",
            Self::Next16 => "https://nextjs.org/docs/app/getting-started/installation",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeDiscoveryInput {
    /// Selects the explicit Vite 7/8 or Next.js 16 baseline policy.
    pub framework: PreviewFramework,
    /// PATH is supplied separately from the probe environment. None means no PATH search.
    #[serde(default)]
    pub path: Option<String>,
    /// Absolute node/node.exe paths, searched before PATH. These are caller-owned.
    #[serde(default)]
    pub candidate_paths: Vec<String>,
    /// The probe inherits no ambient environment. Node injection hooks are removed.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Already resolved UI locale; unavailable translations explicitly fall back to English.
    #[serde(default = "default_locale")]
    pub locale: String,
    /// Clamped to 100..=2000 ms; the whole discovery also has a six-second budget.
    #[serde(default = "default_timeout")]
    pub probe_timeout_ms: u64,
}
fn default_locale() -> String {
    "en".into()
}
fn default_timeout() -> u64 {
    2_000
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeStatus {
    Ready,
    Missing,
    Incompatible,
    Unreadable,
    Cancelled,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeSource {
    CandidatePath,
    Path,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeFailure {
    Spawn,
    TimedOut,
    Cancelled,
    OutputLimit,
    Containment,
    ExitNonzero,
    InvalidVersion,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeAttempt {
    pub executable_path: String,
    pub source: NodeSource,
    pub version: Option<String>,
    pub failure: Option<ProbeFailure>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NodeDiscoveryResult {
    pub status: NodeStatus,
    pub executable_path: Option<String>,
    pub version: Option<String>,
    pub source: Option<NodeSource>,
    pub policy: NodeCompatibilityPolicy,
    pub policy_source: String,
    pub requirement: String,
    pub message_key: String,
    pub message: String,
    pub resolved_locale: String,
    pub uses_fallback: bool,
    pub attempts: Vec<NodeAttempt>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NodeVersion(u32, u32, u32);
impl NodeVersion {
    fn parse(output: &str) -> Option<Self> {
        let value = output.trim().strip_prefix('v')?;
        let mut parts = value.split('.');
        let mut component = || {
            let text = parts.next()?;
            if text.is_empty()
                || !text.bytes().all(|byte| byte.is_ascii_digit())
                || (text.len() > 1 && text.starts_with('0'))
            {
                return None;
            }
            text.parse::<u32>().ok()
        };
        let version = Self(component()?, component()?, component()?);
        if parts.next().is_some() {
            return None;
        }
        Some(version)
    }
    fn supports(self, framework: PreviewFramework) -> bool {
        let Self(major, minor, patch) = self;
        match framework.policy() {
            NodeCompatibilityPolicy::Vite7And8 => {
                (major == 20 && (minor, patch) >= (19, 0)) || (major, minor, patch) >= (22, 12, 0)
            }
            NodeCompatibilityPolicy::Next16 => (major, minor, patch) >= (20, 9, 0),
        }
    }
    fn text(self) -> String {
        format!("{}.{}.{}", self.0, self.1, self.2)
    }
}
trait Runtime {
    fn executable(&self, path: &str) -> bool;
    fn probe(
        &mut self,
        path: &str,
        env: &BTreeMap<String, String>,
        timeout: Duration,
        cancelled: &AtomicBool,
    ) -> Result<String, ProbeFailure>;
}

struct NativeRuntime;
impl Runtime for NativeRuntime {
    fn executable(&self, path: &str) -> bool {
        platform::executable(path)
    }
    fn probe(
        &mut self,
        path: &str,
        env: &BTreeMap<String, String>,
        timeout: Duration,
        cancelled: &AtomicBool,
    ) -> Result<String, ProbeFailure> {
        use codevalanche_process_supervisor::bounded_probe::{self, ProbeError};
        let mut command = Command::new(path);
        command.arg("--version").env_clear().envs(env);
        // The probe has no project cwd, including for DLL lookup on Windows.
        if let Some(parent) = std::path::Path::new(path).parent() {
            command.current_dir(parent);
        }
        let output = bounded_probe::run(&mut command, timeout, MAX_PROBE_OUTPUT, cancelled)
            .map_err(|error| match error {
                ProbeError::TimedOut => ProbeFailure::TimedOut,
                ProbeError::Cancelled => ProbeFailure::Cancelled,
                ProbeError::OutputLimit => ProbeFailure::OutputLimit,
                ProbeError::Unsupported | ProbeError::Containment => ProbeFailure::Containment,
                ProbeError::Spawn | ProbeError::Io => ProbeFailure::Spawn,
            })?;
        if !output.success {
            return Err(ProbeFailure::ExitNonzero);
        }
        String::from_utf8(output.stdout).map_err(|_| ProbeFailure::InvalidVersion)
    }
}

/// Qualify a human-installed Node.js using explicit caller inputs only.
pub fn discover(input: &NodeDiscoveryInput) -> NodeDiscoveryResult {
    discover_with_cancellation(input, &AtomicBool::new(false))
}

/// Cancellation is checked before launch and throughout the owned native probe.
pub fn discover_with_cancellation(
    input: &NodeDiscoveryInput,
    cancelled: &AtomicBool,
) -> NodeDiscoveryResult {
    discover_with_runtime(Platform::host(), input, &mut NativeRuntime, cancelled)
}

fn candidates(platform: Platform, input: &NodeDiscoveryInput) -> Vec<(String, NodeSource)> {
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    let mut add = |path: String, source| {
        if result.len() < MAX_CANDIDATES
            && platform.node_path(&path)
            && seen.insert(platform.identity(&path))
        {
            result.push((path, source));
        }
    };
    for candidate in input.candidate_paths.iter().take(MAX_CANDIDATES) {
        add(candidate.clone(), NodeSource::CandidatePath);
    }
    if let Some(path) = &input.path {
        // Each PATH token is one directory. Empty and relative entries cannot
        // silently turn the current project directory into executable authority.
        for directory in path.split(platform.separator()).take(1_024) {
            if let Some(path) = platform.from_directory(directory) {
                add(path, NodeSource::Path);
            }
        }
    }
    result
}

fn discover_with_runtime(
    platform: Platform,
    input: &NodeDiscoveryInput,
    runtime: &mut impl Runtime,
    cancelled: &AtomicBool,
) -> NodeDiscoveryResult {
    let started = Instant::now();
    let policy = input.framework.policy();
    let mut result = NodeDiscoveryResult {
        status: NodeStatus::Missing,
        executable_path: None,
        version: None,
        source: None,
        policy,
        policy_source: policy.source().into(),
        requirement: policy.requirement().into(),
        message_key: String::new(),
        message: String::new(),
        resolved_locale: String::new(),
        uses_fallback: false,
        attempts: Vec::new(),
    };
    let env: BTreeMap<_, _> = input
        .env
        .iter()
        .filter(|(key, _)| {
            !key.eq_ignore_ascii_case("NODE_OPTIONS") && !key.eq_ignore_ascii_case("NODE_PATH")
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let mut first_incompatible = None;
    for (path, source) in candidates(platform, input) {
        if cancelled.load(Ordering::Acquire) {
            result.status = NodeStatus::Cancelled;
            break;
        }
        let remaining = DISCOVERY_BUDGET.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            break;
        }
        if !runtime.executable(&path) {
            continue;
        }
        let timeout =
            Duration::from_millis(input.probe_timeout_ms.clamp(100, 2_000)).min(remaining);
        let probe = runtime
            .probe(&path, &env, timeout, cancelled)
            .and_then(|output| NodeVersion::parse(&output).ok_or(ProbeFailure::InvalidVersion));
        let mut attempt = NodeAttempt {
            executable_path: path,
            source,
            version: None,
            failure: None,
        };
        match probe {
            Ok(version) => {
                attempt.version = Some(version.text());
                if version.supports(input.framework) {
                    result.status = NodeStatus::Ready;
                    result.executable_path = Some(attempt.executable_path.clone());
                    result.version = attempt.version.clone();
                    result.source = Some(source);
                } else if first_incompatible.is_none() {
                    first_incompatible = Some(attempt.clone());
                }
            }
            Err(failure) => {
                attempt.failure = Some(failure);
                if failure == ProbeFailure::Cancelled {
                    result.status = NodeStatus::Cancelled;
                }
            }
        }
        result.attempts.push(attempt);
        if matches!(result.status, NodeStatus::Ready | NodeStatus::Cancelled) {
            break;
        }
    }
    if cancelled.load(Ordering::Acquire) && result.status != NodeStatus::Ready {
        result.status = NodeStatus::Cancelled;
    }
    if !matches!(result.status, NodeStatus::Ready | NodeStatus::Cancelled) {
        if let Some(attempt) = first_incompatible {
            result.status = NodeStatus::Incompatible;
            result.executable_path = Some(attempt.executable_path);
            result.version = attempt.version;
            result.source = Some(attempt.source);
        } else if !result.attempts.is_empty() {
            result.status = NodeStatus::Unreadable;
        }
    }
    messages::apply(&mut result, &input.locale);
    result
}

#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/git/fn6a-preview-node-unit.rs"
    ));
}
