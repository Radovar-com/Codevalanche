//! Local session scheduling signals. No route, status snapshot, file read or
//! online check is needed to ask whether a native owner is working.
use crate::native_composition::{agents, agents_automations};
use codevalanche_agent_runtime::{actors::parked, workspace::queue_tick};

#[derive(Default)]
struct Sources {
    agents: Option<bool>,
    automations: Option<bool>,
    sidecar: bool,
    parked: bool,
    queue: bool,
    remote: bool,
}

impl Sources {
    fn busy(&self) -> bool {
        self.agents.unwrap_or(self.sidecar)
            || self.automations.unwrap_or(self.sidecar)
            || self.parked
            || self.queue
            || self.remote
    }
}

pub(crate) fn session_busy() -> bool {
    let agents = agents::composed_runtime().map(|runtime| runtime.has_session_work());
    let automations = agents_automations::domain().map(|domain| domain.has_session_work());
    Sources {
        agents,
        automations,
        sidecar: (agents.is_none() || automations.is_none())
            && crate::fn7_auth::installed().is_some_and(|auth| auth.node_holds_runs()),
        parked: parked::process_ledger().is_some_and(|ledger| ledger.has_session_work()),
        queue: queue_tick::wake_work_in_progress() != 0,
        remote: crate::native_route_extensions::web_remote::session_busy(),
    }
    .busy()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_activity_needs_one_busy_source_or_an_unobserved_sidecar_owner() {
        let idle = Sources {
            agents: Some(false),
            automations: Some(false),
            ..Default::default()
        };
        assert!(!idle.busy());
        assert!(
            !Sources::default().busy(),
            "no worker is installed or running"
        );
        assert!(Sources {
            agents: Some(true),
            ..idle
        }
        .busy());
        assert!(Sources {
            automations: Some(true),
            ..idle
        }
        .busy());
        assert!(Sources {
            parked: true,
            ..idle
        }
        .busy());
        assert!(Sources {
            queue: true,
            ..idle
        }
        .busy());
        assert!(Sources {
            remote: true,
            ..idle
        }
        .busy());
        assert!(Sources {
            agents: None,
            sidecar: true,
            ..idle
        }
        .busy());
        assert!(Sources {
            automations: None,
            sidecar: true,
            ..idle
        }
        .busy());
        assert!(
            !Sources {
                sidecar: true,
                ..idle
            }
            .busy(),
            "both native owners can answer"
        );
    }
}
