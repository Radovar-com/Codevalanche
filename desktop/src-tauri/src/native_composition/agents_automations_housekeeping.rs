//! FN-7 L7a2: the two once-per-process passes Node's minute beat starts, on the
//! shell's beat.
//!
//! - **Unsent chat attachments** (`codevalancheDesktopChatAttachmentExpirySweep.ts`):
//!   a picked file leaves the project folder when a run consumes it, or when
//!   this pass finds it unconsumed and older than a day. Each registered
//!   project of the tenant is visited once per process, one after the other,
//!   through the rule the upload runs (`attachments::collect_expired`, replayed
//!   against Node in `codevalanche-agent-runtime/tests/attachment_expiry.rs`).
//!   A project that cannot be read costs the others nothing.
//! - **Scheduler entries without a definition**
//!   (`codevalancheDesktopAutomationAuthorityRetirement.ts`, #101): an entry
//!   whose automation is gone from every registration of its folder leaves the
//!   scheduler, on the proof the domain's `retirement` module replays against
//!   Node (`tests/retirement.rs`).
//!
//! Both are housekeeping: started on the beat and never awaited, counted from the
//! moment they start (a pass that failed is not retried every minute, the next
//! boot asks again), and neither can fail a beat. The beat runs only outside
//! the boot window, so neither lands inside the boot.
use super::agents_automations::{agent_context, now_iso};
use codevalanche_desktop_domain_api::automations::{self as domain, AdmittedContext};
use codevalanche_projects::ProjectsContext;
use serde_json::json;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// `CodevalancheChatAttachmentExpirySweepReport`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ExpiryReport {
    pub projects: usize,
    pub deleted: usize,
    pub failed: usize,
}

/// `sweepExpiredCodevalancheChatAttachments` over the tenant's registered
/// projects: each in turn, a failure counted and passed over. An unreadable
/// registry is one failure.
pub fn sweep_expired_attachments(projects: &ProjectsContext) -> ExpiryReport {
    let mut report = ExpiryReport::default();
    let manifests = match codevalanche_projects::registry::list(projects) {
        Ok(manifests) => manifests,
        Err(_) => {
            report.failed += 1;
            return report;
        }
    };
    for manifest in &manifests {
        let outcome = (|| {
            let id = manifest["id"].as_str()?;
            let root = projects.root(manifest).ok()?;
            let mut at = projects.clone();
            at.now = now_iso();
            codevalanche_agent_runtime::http::metadata::attachments::collect_expired(&at, &root, id).ok()
        })();
        match outcome {
            Some(deleted) => {
                report.deleted += deleted;
                report.projects += 1;
            }
            None => report.failed += 1,
        }
        // Off the loop between projects: the app's own requests go first.
        std::thread::yield_now();
    }
    report
}

/// `resolveCodevalancheDesktopAutomationRegistryRoots`: the registry the store
/// uses, and the default one under the profile's user data when it differs.
pub fn registry_roots(storage_root: &Path, user_data: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = vec![storage_root.to_path_buf()];
    if let Some(dir) = user_data.filter(|dir| dir.is_absolute()) {
        roots.push(dir.join(".creator-workspaces"));
    }
    let mut seen = HashSet::new();
    roots.retain(|root| seen.insert(root.clone()));
    roots
}

/// The beat's housekeeping: whose turn it is, and what it needs.
pub struct Housekeeping {
    base: ProjectsContext,
    roots: Vec<PathBuf>,
    domain: OnceLock<Weak<domain::AutomationDomain>>,
    attachments: Mutex<HashSet<String>>,
    authorities: Mutex<HashSet<String>>,
}

impl Housekeeping {
    pub fn new(base: ProjectsContext, user_data: Option<&Path>) -> Self {
        Self {
            roots: registry_roots(&base.storage_root, user_data),
            base,
            domain: OnceLock::new(),
            attachments: Mutex::default(),
            authorities: Mutex::default(),
        }
    }
    /// The domain this housekeeping retires scheduler entries of; set once,
    /// when the domain has been opened (the domain holds the beat that holds
    /// this).
    pub fn bind(&self, domain: &Arc<domain::AutomationDomain>) {
        let _ = self.domain.set(Arc::downgrade(domain));
    }

    /// Whether this is the tenant's first ask for the pass; counted from now.
    fn first(set: &Mutex<HashSet<String>>, tenant: &str) -> bool {
        set.lock().map(|mut tenants| tenants.insert(tenant.to_owned())).unwrap_or(false)
    }

    /// Starts this tenant's two passes, once each per process, without waiting
    /// for them.
    pub fn start(self: &Arc<Self>, context: &AdmittedContext) {
        let tenant = context.tenant_id.clone();
        if Self::first(&self.attachments, &tenant) {
            let this = self.clone();
            let context = context.clone();
            let _ = std::thread::Builder::new().name("attachment-expiry".into()).spawn(move || {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let projects = agent_context(&this.base, &context, "req_attachment_expiry").projects;
                    let report = sweep_expired_attachments(&projects);
                    // 1.1.37: Gemini's per-run copies left by a run that never ended here.
                    codevalanche_agent_runtime::runtime::native_plans::sweep_gemini_attachments(&projects.profile_dir, std::time::Duration::from_secs(24 * 3600));
                    // One line, with numbers, or none.
                    if report.deleted > 0 || report.failed > 0 {
                        crate::logging::boot_event(
                            "native.chat-attachment-expiry",
                            "swept",
                            Some(json!({"projects": report.projects, "deleted": report.deleted, "failed": report.failed})),
                        );
                    }
                }));
            });
        }
        if Self::first(&self.authorities, &tenant) {
            let this = self.clone();
            let _ = std::thread::Builder::new().name("stale-authority-retirement".into()).spawn(move || {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let Some(domain) = this.domain.get().and_then(Weak::upgrade) else { return };
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    match domain.sweep_stale_authorities(&this.roots, now) {
                        Ok(report) => {
                            let kept = report.unknown_owner.len() + report.unreadable_owner.len() + report.census_incomplete.len();
                            if !report.retired.is_empty() || !report.failed.is_empty() || kept > 0 {
                                crate::logging::boot_event(
                                    "native.stale-automation-authorities",
                                    "swept",
                                    Some(json!({
                                        "removed": report.retired.len(),
                                        "failed": report.failed.len(),
                                        "keptDefined": report.defined.len(),
                                        "keptUnknownOwner": report.unknown_owner.len(),
                                        "keptUnreadableOwner": report.unreadable_owner.len(),
                                        "keptCensusIncomplete": report.census_incomplete.len(),
                                        "registrations": report.registrations,
                                        "undeterminedRegistrations": report.undetermined_registrations,
                                    })),
                                );
                            }
                        }
                        Err(error) => crate::logging::boot_event(
                            "native.stale-automation-authorities",
                            "did_not_run",
                            Some(json!({"errorCode": error.code})),
                        ),
                    }
                }));
            });
        }
    }
}

#[cfg(test)]
#[path = "agents_automations_housekeeping_tests.rs"]
mod tests;
