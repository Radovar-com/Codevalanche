//! `workspaceIosPreviewController.ts`: serializes the human's and the agent's
//! actions on the same pixels. Authority is checked at dispatch time. An
//! observation stays valid until a mutation (revision) or a new
//! document/session; there is no clock, so a slow model turn still lands.
use super::{
    profiles::{self, Orientation, Selection},
    request::{self, Action, ActionKind},
    IosError,
};

/// One captured frame of the pane.
#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub observation_id: String,
    /// `data:image/png;base64,...`
    pub image: String,
    pub width: u32,
    pub height: u32,
    pub selection: Selection,
    pub captured_at: u64,
    pub agent_active: Option<bool>,
}

/// What `perform` is given: the candidate selection, the action, who asked,
/// the current grant check and the revision the action belongs to.
pub type Perform<'a> = dyn FnMut(&Selection, &Action, bool, &dyn Fn() -> bool, u64) -> Result<Frame, IosError> + 'a;

#[derive(Default)]
pub struct Controller {
    selection: Selection,
    agent_observation: String,
    /// A `Set` in insertion order.
    observations: Vec<String>,
    scope: String,
    revision: u64,
}

impl Controller {
    pub fn new() -> Self {
        Self::default()
    }

    fn forget(&mut self) {
        self.observations.clear();
    }

    pub fn request(
        &mut self,
        action: &Action,
        authorized: &dyn Fn() -> bool,
        human: bool,
        perform: &mut Perform<'_>,
    ) -> Result<Frame, IosError> {
        if !authorized() {
            self.forget();
            return Err(IosError::new("ios_browser_grant_required"));
        }
        let size = profiles::viewport(&self.selection.model, self.selection.orientation)?;
        let known = action.observation_id.as_deref().filter(|id| self.observations.iter().any(|seen| seen == id));
        request::validate(action, size, known)?;
        let mut candidate = self.selection.clone();
        match action.kind {
            ActionKind::Rotate => {
                candidate.orientation = match candidate.orientation {
                    Orientation::Portrait => Orientation::Landscape,
                    Orientation::Landscape => Orientation::Portrait,
                }
            }
            ActionKind::Model => candidate.model = action.model.clone().unwrap_or_default(),
            ActionKind::Theme => candidate.theme = action.theme.unwrap_or(candidate.theme),
            _ => {}
        }
        let mutation = action.kind != ActionKind::Screenshot;
        if mutation {
            self.revision += 1;
            self.forget();
        }
        let revision = self.revision;
        let mut frame = match perform(&candidate, action, human, authorized, revision) {
            Ok(frame) => frame,
            Err(error) => {
                if mutation {
                    self.forget();
                }
                return Err(error);
            }
        };
        if !authorized() {
            self.forget();
            return Err(IosError::new("ios_browser_grant_required"));
        }
        self.selection = candidate;
        let observation = frame.observation_id.clone();
        let next_scope = observation.rsplit_once(':').map_or("", |(head, _)| head).to_owned();
        if self.scope != next_scope {
            self.forget();
        }
        self.scope = next_scope;
        if !self.observations.contains(&observation) {
            self.observations.push(observation.clone());
        }
        if !human {
            self.agent_observation = observation;
        }
        // Panel polls of an animation never push out the agent's own observation.
        if self.observations.len() > 32 {
            if let Some(at) = self.observations.iter().position(|id| *id != self.agent_observation) {
                self.observations.remove(at);
            }
        }
        frame.agent_active = None;
        Ok(frame)
    }
}
