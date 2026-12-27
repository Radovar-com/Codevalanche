//! Bind admitted native operations to their owners before the service is built.
use crate::http::routes::{RouteDefinition, ROUTES};
use super::action_contract::ActionContract;
#[cfg(test)]
use serde_json::Value;

pub(super) const DECISION_CLIENT_ATTEMPT_MS: u64 = 300_000;
pub(super) const RUN_ID_INVALID: &str = "run_id_invalid";
pub(super) const WORKSPACE_NOT_AUTHORIZED: &str = "codevalanche_agent_run_workspace_not_authorized";

pub(super) struct RunAction {
    pub(super) method: &'static str,
    pub(super) path: &'static str,
    pub(super) action: &'static str,
    native: &'static str,
    #[cfg(test)]
    id: &'static str,
    #[cfg(test)]
    tag: &'static str,
    #[cfg(test)]
    owner: &'static str,
    #[cfg(test)]
    declare: fn() -> ActionContract,
}

impl RunAction {
    pub(super) const fn key(&self) -> (&'static str, &'static str) {
        (self.method, self.native)
    }
}

macro_rules! run_actions {
    ($($name:ident => $owner:ident),+ $(,)?) => {
        $(
            // A missing owner or declaration also fails a non-test build.
            const _: fn() -> ActionContract = super::$owner::operation_contract;
            pub(super) const $name: RunAction = RunAction {
                method: "POST",
                path: concat!("/api/codevalanche-desktop/agent/runs/{runId}/", stringify!($owner)),
                action: "agent.run",
                native: concat!("/api/codevalanche-desktop/agent/runs/[runId]/", stringify!($owner)),
                #[cfg(test)]
                id: concat!("runs.", stringify!($owner)),
                #[cfg(test)]
                tag: stringify!($name),
                #[cfg(test)]
                owner: stringify!($owner),
                #[cfg(test)]
                declare: super::$owner::operation_contract,
            };
        )+
        const ACTIONS: &[RunAction] = &[$($name),+];
    };
}

run_actions! {
    APPROVE => approve,
    QUESTION => question,
    CANCEL => cancel,
}

const fn same(left: &str, right: &str) -> bool {
    let (a, b) = (left.as_bytes(), right.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

// Freeze the remaining native surface without copying its routes. Use FNV-1a
// on each ordered (path, method, action) triple, with NUL after each field.
// Counting alone would accept replacing a route with an undeclared one.
const fn field(mut state: u64, text: &str) -> u64 {
    const PRIME: u64 = 1_099_511_628_211;
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        state = (state ^ bytes[i] as u64).wrapping_mul(PRIME);
        i += 1;
    }
    state.wrapping_mul(PRIME)
}

const fn registered(routes: &[RouteDefinition]) -> bool {
    // A split of two methods into separate entries would change first-match routing.
    if routes.len() != 35 + ACTIONS.len() {
        return false;
    }
    let mut found = [false; ACTIONS.len()];
    let mut remaining = 0;
    let mut surface = 0xcbf2_9ce4_8422_2325;
    let mut i = 0;
    while i < routes.len() {
        let route = &routes[i];
        if route.methods.is_empty() {
            return false;
        }
        let mut j = 0;
        while j < ACTIONS.len() && !same(ACTIONS[j].native, route.path) {
            j += 1;
        }
        if j < ACTIONS.len() {
            let action = &ACTIONS[j];
            if found[j]
                || route.methods.len() != 1
                || !same(action.method, route.methods[0].0)
                || !same(action.action, route.methods[0].1)
            {
                return false;
            }
            found[j] = true;
        } else {
            let mut k = 0;
            while k < route.methods.len() {
                let (method, action) = route.methods[k];
                surface = field(field(field(surface, route.path), method), action);
                remaining += 1;
                k += 1;
            }
        }
        i += 1;
    }
    let mut j = 0;
    while j < found.len() {
        if !found[j] {
            return false;
        }
        j += 1;
    }
    remaining == 50 && surface == 0xef58_efd0_af9d_d11b
}

const _: () = {
    let valid = registered(ROUTES);
    assert!(valid, "Agent route declaration missing or native method, path or action changed");
};

#[path = "message_owners.rs"]
mod message_owners;

#[cfg(test)]
#[path = "action_routes_tests.rs"]
mod tests;
