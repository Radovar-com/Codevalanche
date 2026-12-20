use super::*;
use std::sync::Weak;
/// Exact browser owner registered by native host code, never by a wire flag.
pub trait OwnedPreviewBrowser: Send + Sync {
    fn identity(&self) -> usize;
    fn cancel(&self);
    fn close_confirmed(&self) -> WebResult<()>;
}
#[derive(Default)]
struct State {
    revoked: bool,
    pins: usize,
    browsers: HashMap<usize, Arc<dyn OwnedPreviewBrowser>>,
}
#[derive(Default)]
pub(super) struct Gate {
    state: Mutex<State>,
    wake: Condvar,
}
impl Gate {
    pub fn revoke(&self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).revoked = true;
    }
    pub fn retire(&self) -> WebResult<()> {
        let browsers = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.revoked = true;
            state.browsers.values().cloned().collect::<Vec<_>>()
        };
        for browser in &browsers {
            browser.cancel();
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.pins != 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err(unavailable());
            };
            let (next, _) = self
                .wake
                .wait_timeout(state, remaining)
                .unwrap_or_else(|e| e.into_inner());
            state = next;
        }
        drop(state);
        for browser in browsers {
            browser.close_confirmed()?;
        }
        Ok(())
    }
}
fn unavailable() -> ProjectsError {
    ProjectsError::new(
        503,
        "preview_browser_retirement_unconfirmed",
        "The owned Preview browser has not confirmed retirement.",
    )
}
/// Host-only, launch-bound capability. No Deserialize or public constructor.
#[derive(Clone)]
pub struct OwnedPreviewProof {
    pub(super) owner: Weak<Inner>,
    pub(super) gate: Arc<Gate>,
    pub(super) key: Key,
    pub(super) user: String,
    pub(super) run: String,
    pub(super) root: PathBuf,
    pub(super) launch: String,
    pub(super) url: String,
}
impl OwnedPreviewProof {
    pub fn tenant(&self) -> &str {
        &self.key.0
    }
    pub fn user(&self) -> &str {
        &self.user
    }
    pub fn workspace(&self) -> &str {
        &self.key.1
    }
    pub fn run(&self) -> &str {
        &self.run
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn launch(&self) -> &str {
        &self.launch
    }
    pub fn url(&self) -> &str {
        &self.url
    }
    pub fn is_current(&self) -> bool {
        let Some(owner) = self.owner.upgrade() else {
            return false;
        };
        let mut sessions = owner.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = sessions.get_mut(&self.key) else {
            return false;
        };
        !entry.cancel.load(Ordering::Acquire)
            && Arc::ptr_eq(&entry.browser_cleanup.gate, &self.gate)
            && entry.session["status"] == "running"
            && entry.session["launchId"] == self.launch
            && entry.session["url"] == self.url
            && fs::canonicalize(&entry.root).ok().as_ref() == Some(&self.root)
            && entry.runtime.as_mut().is_some_and(Runtime::alive)
    }
    /// The short registration fence serializes publish/admission with Stop.
    /// Browser work runs after this returns, with the pin retaining the port.
    pub fn enter(
        &self,
        browser: Arc<dyn OwnedPreviewBrowser>,
        publish: impl FnOnce() -> WebResult<()>,
    ) -> WebResult<OwnedPreviewPin> {
        if !self.is_current() {
            return Err(unavailable());
        }
        let mut state = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.revoked {
            return Err(unavailable());
        }
        state.browsers.insert(browser.identity(), browser);
        publish()?;
        state.pins += 1;
        Ok(OwnedPreviewPin {
            gate: self.gate.clone(),
        })
    }
}
pub struct OwnedPreviewPin {
    gate: Arc<Gate>,
}
impl Drop for OwnedPreviewPin {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pins -= 1;
        self.gate.wake.notify_all();
    }
}
