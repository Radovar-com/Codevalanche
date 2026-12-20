//! Native bridge to the existing FN5 Preview browser, unavailable to wire callers.
use super::*;
use codevalanche_browser_cdp::Error;
use codevalanche_workspace_preview::{OwnedPreviewBrowser, OwnedPreviewProof};
use codevalanche_workspace_preview::{ProjectsError, WebResult};
use std::sync::Weak;

pub enum OwnedPreviewAction {
    Open,
    Snapshot,
    Navigate(String),
    History(String),
    Click {
        snapshot: String,
        reference: String,
    },
    Type {
        snapshot: String,
        reference: String,
        text: String,
    },
    Scroll {
        x: f64,
        y: f64,
    },
    Press(String),
    Screenshot,
}
impl OwnedPreviewAction {
    fn body(self, proof: &OwnedPreviewProof, run_key: &str) -> Value {
        let mut body = match self {
            Self::Open => json!({"action":"observe","url":proof.url()}),
            Self::Snapshot => json!({"action":"observe"}),
            Self::Navigate(url) => json!({"action":"navigate","url":url}),
            Self::History(direction) => json!({"action":"history","direction":direction}),
            Self::Click {
                snapshot,
                reference,
            } => json!({"action":"click","snapshotId":snapshot,"ref":reference}),
            Self::Type {
                snapshot,
                reference,
                text,
            } => {
                json!({"action":"type","snapshotId":snapshot,"ref":reference,"text":text,"clear":true})
            }
            Self::Scroll { x, y } => json!({"action":"scroll","deltaX":x,"deltaY":y}),
            Self::Press(key) => json!({"action":"press","key":key}),
            Self::Screenshot => json!({"action":"screenshot","fullPage":false}),
        };
        body["workspaceId"] = json!(proof.workspace());
        body["runKey"] = json!(run_key);
        body["expectedLaunchId"] = json!(proof.launch());
        body
    }
}

pub struct OwnedPreviewSession {
    authority: Weak<BrowserAuthority>,
    proof: OwnedPreviewProof,
    tab: String,
    retired: Mutex<bool>,
}
impl OwnedPreviewSession {
    pub fn new(authority: &Arc<BrowserAuthority>, proof: OwnedPreviewProof) -> Self {
        Self {
            authority: Arc::downgrade(authority),
            proof,
            tab: format!("owned-preview-{}", uuid::Uuid::new_v4()),
            retired: Mutex::new(false),
        }
    }
    pub fn tab_id(&self) -> &str {
        &self.tab
    }
    pub fn proof(&self) -> &OwnedPreviewProof {
        &self.proof
    }
    pub fn action(
        &self,
        action: OwnedPreviewAction,
        cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(BrowserAnswer, Option<Vec<u8>>), Error> {
        let owner = self
            .authority
            .upgrade()
            .ok_or_else(|| Error::new("browser_runtime_unavailable"))?;
        let proof = &self.proof;
        let body = action.body(proof, &self.tab);
        let request = BrowserRequest {
            method: "POST".into(),
            path: "/api/codevalanche-desktop/browser/preview".into(),
            query: vec![],
            headers: vec![],
            body: serde_json::to_vec(&body)?,
            subject: BrowserSubject {
                tenant_id: proof.tenant().into(),
                user_id: proof.user().into(),
                roles: vec![],
                disabled_actions: vec![],
            },
            app_origin: String::new(),
        };
        let scope = OperationScope::new(&request, &body);
        let cancel = BrowserCancellation {
            cdp: Cancellation::with_check(cancelled),
            ..Default::default()
        };
        cancel.cdp.check()?;
        let registration = Arc::new(Registration {
            authority: self.authority.clone(),
            tenant: proof.tenant().into(),
            workspace: proof.workspace().into(),
            launch: proof.launch().into(),
        });
        let mut active = None;
        let _pin = proof
            .enter(registration, || {
                let retired = self.retired.lock().unwrap_or_else(|e| e.into_inner());
                if *retired {
                    return Err(ProjectsError::new(
                        409,
                        "BrowserActionCancelled",
                        "The browser run ended.",
                    ));
                }
                active = Some(owner.begin_operation(
                    scope,
                    proof.launch().into(),
                    &cancel,
                    None,
                    owner.retirement_epoch.load(Ordering::Acquire),
                ));
                Ok(())
            })
            .map_err(|error| Error::new(error.code))?;
        let _active = active;
        let mut png = None;
        let answer = owner.preview_inner(&request, &cancel, Some(proof), &mut png);
        cancel.cdp.check()?;
        if !proof.is_current() {
            return Err(Error::new("BrowserNavigationChanged"));
        }
        Ok((answer, png))
    }
    pub fn retire(&self) {
        *self.retired.lock().unwrap_or_else(|e| e.into_inner()) = true;
        if let Some(owner) = self.authority.upgrade() {
            let scope = |scope: &OperationScope| {
                scope.tenant == self.proof.tenant()
                    && scope.user == self.proof.user()
                    && scope.workspace == self.proof.workspace()
                    && scope.run == self.tab
            };
            owner.cancel_operations(|op| scope(&op.scope));
            // Failure remains registered under the launch; Stop retries it before
            // releasing the proxy.
            let _ = owner.close_preview_slots(|slot| slot.owned_preview && scope(&slot.scope));
        }
    }
}
struct Registration {
    authority: Weak<BrowserAuthority>,
    tenant: String,
    workspace: String,
    launch: String,
}
impl OwnedPreviewBrowser for Registration {
    fn identity(&self) -> usize {
        self.authority.as_ptr() as usize
    }
    fn cancel(&self) {
        if let Some(owner) = self.authority.upgrade() {
            owner.cancel_preview_launch(&self.tenant, &self.workspace, &self.launch);
        }
    }
    fn close_confirmed(&self) -> WebResult<()> {
        let owner = self.authority.upgrade().ok_or_else(|| {
            ProjectsError::new(
                503,
                "browser_close_unconfirmed",
                "The original Preview browser authority is unavailable.",
            )
        })?;
        owner
            .close_preview_launch(&self.tenant, &self.workspace, &self.launch)
            .map_err(|error| {
                ProjectsError::new(503, error.code, "Preview browser closure is unconfirmed.")
            })
    }
}
