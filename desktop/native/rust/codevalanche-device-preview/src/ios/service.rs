//! `workspaceIosPreviewRuntime.ts`: the controllers of the panes (one per
//! tenant, user and workspace) and what one action does to the page.
//!
//! The page is behind [`Host`] and [`Page`] so the shell can plug in whatever
//! browser it has. The error codes are Node's.
use super::{
    controller::{Controller, Frame},
    identity::{self, observation_id, preview_scope},
    profiles::{self, SafeArea, Selection, Theme},
    request::{Action, ActionKind},
    IosError,
};
use base64::Engine as _;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

pub use identity::LayoutView;

/// Who asked: the pane (a person) or the agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Human,
    Agent,
}

/// What the browser is asked to open: the workspace's preview, shaped as the
/// selected phone, under the pane's own run key.
pub struct PageRequest<'a> {
    pub workspace_id: &'a str,
    pub run_key: &'a str,
    pub viewport: (u32, u32),
    pub selection: &'a Selection,
}

/// The phone-shaped page. Failures are plain messages (Node's were whatever the
/// browser threw); none of them is one of the pane's codes.
pub trait Page {
    fn session_generation(&self) -> u64;
    fn document_generation(&self) -> u64;
    fn set_safe_area(&mut self, insets: SafeArea) -> Result<(), String>;
    fn emulate_color_scheme(&mut self, theme: Theme) -> Result<(), String>;
    /// `Page.getLayoutMetrics` visual viewport: scale and offsets.
    fn layout_view(&mut self) -> Result<LayoutView, String>;
    fn tap(&mut self, x: f64, y: f64) -> Result<(), String>;
    fn insert_text(&mut self, text: &str) -> Result<(), String>;
    /// A PNG at CSS scale.
    fn screenshot(&mut self) -> Result<Vec<u8>, String>;
}

pub type PageWork<'a> = dyn FnMut(&mut dyn Page) -> Result<(), IosError> + 'a;

pub trait Host: Send + Sync {
    /// `getCodevalancheWorkspace`: the workspace exists.
    fn workspace_exists(&self, workspace_id: &str) -> bool;
    /// `markCodevalancheBrowserHumanControl(workspaceId, "preview_input")`.
    fn mark_human_control(&self, workspace_id: &str);
    /// `runPreviewBrowserCommand`: the preview must be running; `work` runs
    /// against the page. A failure to get a page is any error that is not one of
    /// the pane's codes.
    fn with_page(&self, request: &PageRequest<'_>, work: &mut PageWork<'_>) -> Result<(), IosError>;
    fn now_ms(&self) -> u64;
}

const MAX_CONTROLLERS: usize = 32;
const IDLE_MS: u64 = 10 * 60_000;
const AGENT_WINDOW_MS: u64 = 5000;
const MAX_SCREENSHOT: usize = 2 * 1024 * 1024;

struct Entry {
    seq: u64,
    used: u64,
    agent_at: u64,
    pending: usize,
    controller: Arc<Mutex<Controller>>,
}

pub struct Previews {
    host: Arc<dyn Host>,
    entries: Mutex<HashMap<String, Entry>>,
    sequence: std::sync::atomic::AtomicU64,
}

fn other(message: impl Into<String>) -> IosError {
    IosError(message.into())
}

impl Previews {
    pub fn new(host: Arc<dyn Host>) -> Self {
        Self { host, entries: Mutex::new(HashMap::new()), sequence: Default::default() }
    }

    /// `runIosPreview`. Session auth/tenant and the current browser grant are
    /// supplied by the existing authenticated doors.
    pub fn run(
        &self,
        workspace_id: &str,
        tenant_id: &str,
        user_id: &str,
        action: &Action,
        authorized: &dyn Fn() -> bool,
        source: Source,
    ) -> Result<Frame, IosError> {
        if !authorized() {
            return Err(IosError::new("ios_browser_grant_required"));
        }
        if tenant_id.is_empty() || user_id.is_empty() {
            return Err(IosError::new("ios_scope_required"));
        }
        let scope = preview_scope(tenant_id, user_id, workspace_id);
        if !self.host.workspace_exists(workspace_id) {
            return Err(other("workspace_not_found"));
        }
        let controller = {
            let now = self.host.now_ms();
            let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
            entries.retain(|_, entry| !(entry.pending == 0 && now.saturating_sub(entry.used) > IDLE_MS));
            if !entries.contains_key(&scope) {
                // At capacity the least recently used idle controller makes room; only a full set of busy ones refuses.
                if entries.len() >= MAX_CONTROLLERS {
                    let idle = entries.iter().filter(|(_, entry)| entry.pending == 0).min_by_key(|(_, entry)| (entry.used, entry.seq)).map(|(key, _)| key.clone());
                    match idle {
                        Some(key) => {
                            entries.remove(&key);
                        }
                        None => return Err(IosError::new("ios_preview_capacity")),
                    }
                }
                entries.insert(scope.clone(), Entry { seq: self.sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed), used: now, agent_at: 0, pending: 0, controller: Arc::new(Mutex::new(Controller::new())) });
            }
            let entry = entries.get_mut(&scope).expect("entry just made");
            entry.used = now;
            entry.pending += 1;
            entry.controller.clone()
        };
        let human = source == Source::Human;
        let outcome = {
            let mut controller = controller.lock().unwrap_or_else(|p| p.into_inner());
            controller.request(action, authorized, human, &mut |selection, action, human, grant, revision| {
                self.perform(workspace_id, &scope, selection, action, human, grant, revision)
            })
        };
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let now = self.host.now_ms();
        let agent_at = match entries.get_mut(&scope) {
            Some(entry) if Arc::ptr_eq(&entry.controller, &controller) => {
                entry.pending = entry.pending.saturating_sub(1);
                if source == Source::Agent && outcome.is_ok() {
                    entry.agent_at = now;
                }
                entry.agent_at
            }
            _ => 0,
        };
        let mut frame = outcome?;
        frame.agent_active = Some(now.saturating_sub(agent_at) < AGENT_WINDOW_MS);
        Ok(frame)
    }

    #[allow(clippy::too_many_arguments)]
    fn perform(
        &self,
        workspace_id: &str,
        scope: &str,
        selection: &Selection,
        action: &Action,
        human: bool,
        authorized: &dyn Fn() -> bool,
        revision: u64,
    ) -> Result<Frame, IosError> {
        // Only input reaches the app; rotate/model/theme change local emulation and must not invalidate the agent's other browser session.
        let input = matches!(action.kind, ActionKind::Tap | ActionKind::Type);
        if human && input {
            self.host.mark_human_control(workspace_id);
        }
        let viewport = profiles::viewport(&selection.model, selection.orientation)?;
        let mut frame: Option<Frame> = None;
        let request = PageRequest { workspace_id, run_key: scope, viewport, selection };
        let now = || self.host.now_ms();
        self.host.with_page(&request, &mut |page| {
            let session = page.session_generation();
            let document = page.document_generation();
            let identity = (session, document);
            // A launch, navigation or human takeover between screenshots invalidates input.
            let mut point = (0.0, 0.0);
            page.set_safe_area(profiles::safe_area(selection)?).map_err(other)?;
            page.emulate_color_scheme(selection.theme).map_err(other)?;
            if action.kind == ActionKind::Tap {
                let view = page.layout_view().map_err(other)?;
                point = identity::layout_point(action.x.unwrap_or(f64::NAN), action.y.unwrap_or(f64::NAN), view)?;
            }
            if !authorized() {
                return Err(IosError::new("ios_browser_grant_required"));
            }
            if input {
                let prefix = format!("{}:{}:", page.session_generation(), page.document_generation());
                let current = (page.session_generation(), page.document_generation());
                if !action.observation_id.as_deref().is_some_and(|id| id.starts_with(&prefix)) || identity != current {
                    return Err(IosError::new("ios_observation_stale"));
                }
            }
            match action.kind {
                ActionKind::Tap => page.tap(point.0, point.1).map_err(other)?,
                ActionKind::Type => page.insert_text(action.text.as_deref().unwrap_or("")).map_err(other)?,
                _ => {}
            }
            // Once input is dispatched the action happened: a navigation it caused (link, submit) is its result, never a
            // failure the agent would retry (double submit, text typed twice). "stale" is only raised before input.
            let sent = input;
            let mut attempt = 1;
            while frame.is_none() {
                let generation = page.document_generation();
                let image = match page.screenshot() {
                    Ok(image) => image,
                    Err(error) => {
                        if !sent {
                            return Err(other(error));
                        }
                        if attempt >= 3 {
                            return Err(IosError::new("ios_input_sent_screenshot_failed"));
                        }
                        attempt += 1;
                        continue;
                    }
                };
                if image.len() > MAX_SCREENSHOT {
                    return Err(IosError::new("ios_screenshot_too_large"));
                }
                let moved = generation != page.document_generation();
                if moved && !sent {
                    return Err(IosError::new("ios_observation_stale"));
                }
                // Still navigating after three captures: return the frame under its pre-capture identity, which no later input can use.
                if moved && attempt < 3 {
                    attempt += 1;
                    continue;
                }
                frame = Some(Frame {
                    observation_id: observation_id(page.session_generation(), generation, revision, &image),
                    image: format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&image)),
                    width: viewport.0,
                    height: viewport.1,
                    selection: selection.clone(),
                    captured_at: now(),
                    agent_active: None,
                });
                attempt += 1;
            }
            Ok(())
        })?;
        frame.ok_or_else(|| other("ios_preview_unavailable"))
    }
}
